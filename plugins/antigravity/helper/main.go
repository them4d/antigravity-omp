package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	defaultEndpoint        = "https://daily-cloudcode-pa.googleapis.com"
	defaultAicodeEndpoint  = "https://aicode.googleapis.com"
	oauthClientID          = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
	clientSecretB64        = "R09DU1BYLUs1OEZXUjQ4NkxkTEoxbUxCOHNYQzR6NnFEQWY="
	unifiedOAuthClientID   = "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com"
	unifiedClientSecretB64 = "R09DU1BYLTlZUVdwRjdSV0RDMFFUZGotWXhLTXdSMFp0c1g="
	agyClientVersion       = "1.6.7"
	agyClientCL            = "1055525670"

	opTimeout        = 30 * time.Second
	discoveryTimeout = 15 * time.Second  // omp gives up on a model list after 15 s
	sideTimeout      = 150 * time.Second // the whole retry schedule takes ~110 s
	periodicRefresh  = 6 * time.Minute
	maxCloudAttempts = 7
)

var (
	loadCodeAssistBody = []byte(`{"metadata":{"ideType":"ANTIGRAVITY"}}`)
	aicodeProjectBody  = []byte(`{"project":"aicode-consumers"}`)
	tokenEndpoint      = "https://oauth2.googleapis.com/token"
	agyUserAgent       = buildUserAgent()
)

type inMsg struct {
	ID           int64
	Op           string
	Body         string
	Endpoint     string
	Target       int64
	TrajectoryID string
	Retry        bool
}

func emitError(id int64, status int, message string) {
	m := map[string]any{"id": id, "type": "error", "message": message}
	if status != 0 {
		m["status"] = status
	}
	emit(m)
}

func endpointFrom(explicit, envName, fallback string) string {
	endpoint := explicit
	if endpoint == "" {
		endpoint = os.Getenv(envName)
	}
	if endpoint == "" {
		endpoint = fallback
	}
	return strings.TrimRight(endpoint, "/")
}

func normalizeEndpoint(endpoint string) string {
	return endpointFrom(endpoint, "AGY_DIRECT_ENDPOINT", defaultEndpoint)
}

// buildUserAgent returns agy's CLI User-Agent. agy sends this exact form on
// every host; the telemetry tokens only appear when the server force-disables data
// collection, and host_path only in ACP mode.
func buildUserAgent() string {
	osType := hostOS()
	switch osType {
	case "windows", "linux", "darwin":
	default:
		osType = "linux"
	}
	arch := hostArch()
	switch arch {
	case "amd64", "arm64":
	default:
		arch = "amd64"
	}
	return fmt.Sprintf(
		"antigravity/cli/%s (aidev_client; os_type=%s; arch=%s; cl=%s; auth_method=consumer)",
		agyClientVersion, osType, arch, agyClientCL,
	)
}

func newCloudClient(roots *x509.CertPool) *http.Client {
	transport := &http.Transport{
		Proxy:       http.ProxyFromEnvironment,
		DialContext: dialHost,
		TLSClientConfig: &tls.Config{
			RootCAs:    roots,
			MinVersion: tls.VersionTLS12,
			NextProtos: []string{"http/1.1"},
		},
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          32,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 300 * time.Second,
	}
	return &http.Client{Transport: transport}
}

// http.DefaultClient would use Bun's fetch on js/wasm, and with it Bun's TLS fingerprint.
func newOAuthClient(roots *x509.CertPool) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = dialHost
	transport.TLSClientConfig = &tls.Config{RootCAs: roots}
	return &http.Client{Transport: transport}
}

type storedToken struct {
	Token struct {
		AccessToken  string `json:"access_token"`
		TokenType    string `json:"token_type"`
		RefreshToken string `json:"refresh_token"`
		Expiry       string `json:"expiry"`
	} `json:"token"`
	AuthMethod string `json:"auth_method"`
	Unified    bool   `json:"unified"`
}

type tokenManager struct {
	client    *http.Client
	mu        sync.Mutex
	loaded    bool
	fromStore bool
	access    string
	refresh   string
	expiry    time.Time
	unified   bool
}

// readStoreLocked loads agy's persisted credential; fields change only on success.
func (tm *tokenManager) readStoreLocked() error {
	raw, err := readCredentialJSON()
	if err != nil {
		return fmt.Errorf("antigravity credential unavailable: %w", err)
	}
	var stored storedToken
	if err := json.Unmarshal(raw, &stored); err != nil {
		return fmt.Errorf("antigravity credential is not valid JSON: %w", err)
	}
	if stored.AuthMethod != "" && stored.AuthMethod != "consumer" {
		return fmt.Errorf("antigravity credential is not a consumer login (auth_method=%q)", stored.AuthMethod)
	}
	if stored.Token.AccessToken == "" {
		return errors.New("antigravity credential has no access token")
	}
	var expiry time.Time
	if stored.Token.Expiry != "" {
		if parsed, err := time.Parse(time.RFC3339, stored.Token.Expiry); err == nil {
			expiry = parsed
		}
	}
	tm.access = stored.Token.AccessToken
	tm.refresh = stored.Token.RefreshToken
	tm.expiry = expiry
	tm.unified = stored.Unified
	return nil
}

func (tm *tokenManager) validFor(margin time.Duration) bool {
	return tm.access != "" && (tm.expiry.IsZero() || time.Now().Add(margin).Before(tm.expiry))
}

func (tm *tokenManager) refreshLocked(ctx context.Context) error {
	if tm.refresh == "" {
		return errors.New("antigravity credential has no refresh token")
	}
	clientID, secretB64 := oauthClientID, clientSecretB64
	if tm.unified {
		clientID, secretB64 = unifiedOAuthClientID, unifiedClientSecretB64
	}
	secretBytes, err := base64.StdEncoding.DecodeString(secretB64)
	if err != nil {
		return err
	}
	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("client_id", clientID)
	form.Set("client_secret", string(secretBytes))
	form.Set("refresh_token", tm.refresh)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := tm.client.Do(req)
	if err != nil {
		return fmt.Errorf("token refresh request failed: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("token refresh failed: HTTP %d", resp.StatusCode)
	}
	var refreshed struct {
		AccessToken  string `json:"access_token"`
		ExpiresIn    int64  `json:"expires_in"`
		RefreshToken string `json:"refresh_token"`
	}
	if err := json.Unmarshal(body, &refreshed); err != nil || refreshed.AccessToken == "" {
		return errors.New("token refresh returned no access token")
	}
	tm.access = refreshed.AccessToken
	if refreshed.RefreshToken != "" {
		tm.refresh = refreshed.RefreshToken
	}
	if refreshed.ExpiresIn > 0 {
		tm.expiry = time.Now().Add(time.Duration(refreshed.ExpiresIn) * time.Second)
	} else {
		tm.expiry = time.Now().Add(time.Hour)
	}
	return nil
}

// Access returns a usable access token. Near expiry it first re-reads the
// credential store, because agy refreshes and persists the token itself, and only
// then refreshes via OAuth. Refreshed tokens stay in memory.
func (tm *tokenManager) Access(ctx context.Context) (string, error) {
	tm.mu.Lock()
	defer tm.mu.Unlock()
	if !tm.loaded {
		if override := os.Getenv("AGY_DIRECT_TOKEN"); override != "" {
			tm.access = override
		} else {
			if err := tm.readStoreLocked(); err != nil {
				return "", err
			}
			tm.fromStore = true
		}
		tm.loaded = true
	}
	const margin = 60 * time.Second
	if tm.validFor(margin) {
		return tm.access, nil
	}
	if tm.fromStore {
		if err := tm.readStoreLocked(); err == nil && tm.validFor(margin) {
			return tm.access, nil
		}
	}
	if err := tm.refreshLocked(ctx); err != nil {
		if tm.validFor(0) {
			return tm.access, nil
		}
		return "", err
	}
	return tm.access, nil
}

// projectCall coalesces concurrent project discovery for one endpoint.
type projectCall struct {
	done    chan struct{}
	project string
	plan    string
	err     error
}

type service struct {
	tokens     *tokenManager
	cloud      *http.Client
	aicode     string
	mu         sync.Mutex
	projects   map[string]*projectCall
	aicodeOnce sync.Once
	aicodeDone chan struct{}
}

func transientCloudStatus(status int) bool {
	switch status {
	case http.StatusRequestTimeout, http.StatusTooManyRequests, http.StatusInternalServerError,
		http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	default:
		return false
	}
}

// retryDelay is the wait before attempt retry+1, matching agy's observed schedule:
// 4 s, then 6/12/24/24/24 s with ±20% jitter.
func retryDelay(retry int) time.Duration {
	if retry == 1 {
		return 4 * time.Second
	}
	base := [...]time.Duration{6 * time.Second, 12 * time.Second, 24 * time.Second, 24 * time.Second, 24 * time.Second}[retry-2]
	return time.Duration(float64(base) * (0.8 + 0.4*rand.Float64()))
}

type googleErrorBody struct {
	Error struct {
		Details []struct {
			Type       string `json:"@type"`
			RetryDelay string `json:"retryDelay"`
		} `json:"details"`
	} `json:"error"`
}

// serverRetryDelay reads google.rpc.RetryInfo.retryDelay from an error body
// (a JSON object, or the one-element array streaming endpoints return).
func serverRetryDelay(body []byte) time.Duration {
	var payload googleErrorBody
	if json.Unmarshal(body, &payload) != nil {
		var list []googleErrorBody
		if json.Unmarshal(body, &list) != nil || len(list) == 0 {
			return 0
		}
		payload = list[0]
	}
	for _, detail := range payload.Error.Details {
		if !strings.HasSuffix(detail.Type, "google.rpc.RetryInfo") {
			continue
		}
		if delay, err := time.ParseDuration(detail.RetryDelay); err == nil {
			return delay
		}
	}
	return 0
}

// sendOnce issues one request with agy's header set. Go writes Host, User-Agent,
// Content-Length, then the remaining headers sorted, then Accept-Encoding; a nil
// body (GET) carries neither Content-Length nor Content-Type.
func (s *service) sendOnce(ctx context.Context, method, target string, body []byte) (*http.Response, error) {
	token, err := s.tokens.Access(ctx)
	if err != nil {
		return nil, err
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("User-Agent", agyUserAgent)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Aicode-Account-Track", "consumer")
	return s.cloud.Do(req)
}

// send makes up to `attempts` tries on transport failures and transient statuses,
// before any response body reaches the caller, on agy's backoff schedule. Requests
// that fail a model turn get one attempt: omp retries the turn itself.
func (s *service) send(ctx context.Context, attempts int, method, target string, body []byte) (*http.Response, error) {
	var lastErr error
	var serverDelay time.Duration
	for attempt := 1; attempt <= attempts; attempt++ {
		if attempt > 1 {
			delay := max(retryDelay(attempt-1), serverDelay)
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, fmt.Errorf("%w after %d attempts: %w", ctx.Err(), attempt-1, lastErr)
			case <-timer.C:
			}
		}
		resp, err := s.sendOnce(ctx, method, target, body)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			lastErr = err
			serverDelay = 0
			continue
		}
		if !transientCloudStatus(resp.StatusCode) {
			return resp, nil
		}
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
		serverDelay = serverRetryDelay(errBody)
		lastErr = fmt.Errorf("HTTP %d %s: %s", resp.StatusCode, http.StatusText(resp.StatusCode), errorText(errBody))
	}
	if attempts == 1 {
		return nil, lastErr
	}
	return nil, fmt.Errorf("request failed after %d attempts: %w", attempts, lastErr)
}

// fire sends a side request whose response agy does not need; failures are ignored.
func (s *service) fire(method, target string, body []byte) {
	ctx, cancel := context.WithTimeout(context.Background(), sideTimeout)
	defer cancel()
	resp, err := s.send(ctx, maxCloudAttempts, method, target, body)
	if err != nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	_ = resp.Body.Close()
}

func readErrorText(resp *http.Response) string {
	if resp == nil || resp.Body == nil {
		return ""
	}
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return errorText(data)
}

func errorText(data []byte) string {
	text := strings.TrimSpace(string(data))
	if len(text) > 4000 {
		text = text[:4000]
	}
	return text
}

type codeAssistTier struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type loadCodeAssistResponse struct {
	Project      string           `json:"cloudaicompanionProject"`
	PaidTier     json.RawMessage  `json:"paidTier"`
	CurrentTier  codeAssistTier   `json:"currentTier"`
	AllowedTiers []codeAssistTier `json:"allowedTiers"`
}

func extractPlanName(resp loadCodeAssistResponse) string {
	var paid codeAssistTier
	if len(resp.PaidTier) > 0 {
		_ = json.Unmarshal(resp.PaidTier, &paid)
	}
	if name := strings.TrimSpace(paid.Name); name != "" {
		return name
	}
	if name := strings.TrimSpace(resp.CurrentTier.Name); name != "" {
		return name
	}
	currentID := strings.TrimSpace(resp.CurrentTier.ID)
	if currentID != "" {
		for _, tier := range resp.AllowedTiers {
			if strings.TrimSpace(tier.ID) == currentID {
				if name := strings.TrimSpace(tier.Name); name != "" {
					return name
				}
			}
		}
	}
	if id := strings.TrimSpace(paid.ID); id != "" {
		return id
	}
	return currentID
}

func (s *service) loadCodeAssist(ctx context.Context, attempts int, endpoint string, body []byte) (loadCodeAssistResponse, error) {
	var out loadCodeAssistResponse
	resp, err := s.send(ctx, attempts, http.MethodPost, endpoint+"/v1internal:loadCodeAssist", body)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out, fmt.Errorf("loadCodeAssist failed: HTTP %d: %s", resp.StatusCode, readErrorText(resp))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return out, fmt.Errorf("loadCodeAssist response parse failed: %w", err)
	}
	return out, nil
}

func (s *service) discoverProject(ctx context.Context, attempts int, endpoint string) (string, string, error) {
	first, err := s.loadCodeAssist(ctx, attempts, endpoint, loadCodeAssistBody)
	if err != nil {
		return "", "", err
	}
	project := first.Project
	plan := extractPlanName(first)
	rawPaid := bytes.TrimSpace(first.PaidTier)
	hasPaidTier := len(rawPaid) > 0 && string(rawPaid) != "null"
	if project != "" && !hasPaidTier {
		secondBody, _ := json.Marshal(map[string]any{
			"cloudaicompanionProject": project,
			"metadata":                map[string]string{"ideType": "ANTIGRAVITY"},
		})
		if second, err := s.loadCodeAssist(ctx, attempts, endpoint, secondBody); err == nil {
			if second.Project != "" {
				project = second.Project
			}
			if secondPlan := extractPlanName(second); secondPlan != "" {
				plan = secondPlan
			}
		}
	}
	if project == "" {
		return "", "", errors.New("loadCodeAssist did not return a cloudaicompanionProject")
	}
	return project, plan, nil
}

func (s *service) ensureProjectWithPlan(ctx context.Context, attempts int, endpoint string) (string, string, error) {
	if override := os.Getenv("AGY_DIRECT_PROJECT"); override != "" {
		return override, "", nil
	}
	s.mu.Lock()
	call := s.projects[endpoint]
	if call == nil {
		call = &projectCall{done: make(chan struct{})}
		s.projects[endpoint] = call
		s.mu.Unlock()
		call.project, call.plan, call.err = s.discoverProject(ctx, attempts, endpoint)
		if call.err != nil {
			s.mu.Lock()
			delete(s.projects, endpoint)
			s.mu.Unlock()
		} else {
			s.boot(endpoint, call.project)
		}
		close(call.done)
	} else {
		s.mu.Unlock()
	}
	select {
	case <-call.done:
		return call.project, call.plan, call.err
	case <-ctx.Done():
		return "", "", ctx.Err()
	}
}

func (s *service) ensureProject(ctx context.Context, attempts int, endpoint string) (string, error) {
	project, _, err := s.ensureProjectWithPlan(ctx, attempts, endpoint)
	return project, err
}

// boot starts the side traffic agy's language server produces once a project is
// known: the warmup sequence, the AICode boot calls, and the 6-minute refresh.
func (s *service) boot(endpoint, project string) {
	projectBody, _ := json.Marshal(map[string]string{"project": project})
	go s.warmup(endpoint, projectBody)
	s.startAicodeBoot()
	go s.periodic(endpoint, projectBody)
}

// warmup reproduces agy's boot after the first loadCodeAssist (fetchAvailableModels
// comes from the extension's roster op). Each phase runs concurrently, phases in order.
func (s *service) warmup(endpoint string, projectBody []byte) {
	phases := [][]string{
		{"fetchAdminControls", "retrieveUserQuotaSummary", "fetchUserInfo"},
		{"loadCodeAssist"},
		{"listExperiments", "fetchUserInfo"},
		{"loadCodeAssist"},
		{"listExperiments"},
	}
	for _, phase := range phases {
		var wg sync.WaitGroup
		for _, method := range phase {
			body := projectBody
			if method == "loadCodeAssist" {
				body = loadCodeAssistBody
			}
			wg.Go(func() { s.fire(http.MethodPost, endpoint+"/v1internal:"+method, body) })
		}
		wg.Wait()
	}
}

func (s *service) periodic(endpoint string, projectBody []byte) {
	ticker := time.NewTicker(periodicRefresh)
	defer ticker.Stop()
	for range ticker.C {
		s.fire(http.MethodPost, endpoint+"/v1internal:fetchAvailableModels", projectBody)
		s.fire(http.MethodPost, endpoint+"/v1internal:loadCodeAssist", loadCodeAssistBody)
	}
}

// startAicodeBoot sends agy's once-per-process AICode calls in the background.
func (s *service) startAicodeBoot() {
	s.aicodeOnce.Do(func() {
		go func() {
			defer close(s.aicodeDone)
			calls := []struct {
				method, path string
				body         []byte
			}{
				{http.MethodPost, "/v1internal:fetchUserInfo", aicodeProjectBody},
				{http.MethodGet, "/v1alpha:fetchConfig", nil},
				{http.MethodGet, "/v1alpha:fetchLicenses", nil},
				{http.MethodGet, "/v1alpha:fetchConfig", nil},
				{http.MethodPost, "/v1internal:fetchUserInfo", aicodeProjectBody},
				{http.MethodGet, "/v1alpha:fetchConfig", nil},
			}
			for _, call := range calls {
				s.fire(call.method, s.aicode+call.path, call.body)
			}
		}()
	})
}

// writeTrajectoryACL registers a new trajectory on the AICode host after its boot
// calls, as agy does right before a trajectory's first streamGenerateContent.
func (s *service) writeTrajectoryACL(ctx context.Context, trajectoryID string) error {
	s.startAicodeBoot()
	bootWait, cancelBootWait := context.WithTimeout(ctx, 10*time.Second)
	select {
	case <-s.aicodeDone:
	case <-bootWait.Done():
	}
	cancelBootWait()
	body, _ := json.Marshal(map[string]string{"trajectoryId": trajectoryID})
	aclCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	resp, err := s.send(aclCtx, maxCloudAttempts, http.MethodPost, s.aicode+"/v1internal:writeTrajectoryAcls", body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("writeTrajectoryAcls failed: HTTP %d: %s", resp.StatusCode, readErrorText(resp))
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	return nil
}

func (s *service) roster(ctx context.Context, attempts int, endpoint, project string) (string, error) {
	body, _ := json.Marshal(map[string]string{"project": project})
	resp, err := s.send(ctx, attempts, http.MethodPost, endpoint+"/v1internal:fetchAvailableModels", body)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetchAvailableModels failed: HTTP %d: %s", resp.StatusCode, readErrorText(resp))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func (s *service) quota(ctx context.Context, attempts int, endpoint, project string) (string, error) {
	body, _ := json.Marshal(map[string]string{"project": project})
	resp, err := s.send(ctx, attempts, http.MethodPost, endpoint+"/v1internal:retrieveUserQuotaSummary", body)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("retrieveUserQuotaSummary failed: HTTP %d: %s", resp.StatusCode, readErrorText(resp))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", err
	}
	return string(data), nil
}

var streamCancels sync.Map

func (s *service) handleStream(ctx context.Context, m inMsg) {
	streamCtx, cancel := context.WithCancel(ctx)
	streamCancels.Store(m.ID, cancel)
	defer func() {
		streamCancels.Delete(m.ID)
		cancel()
	}()

	// One attempt: omp retries model requests itself, and retrying here as well
	// would multiply every failure (7 helper attempts x 10 omp retries).
	endpoint := normalizeEndpoint(m.Endpoint)
	resp, err := s.sendOnce(streamCtx, http.MethodPost, endpoint+"/v1internal:streamGenerateContent?alt=sse", []byte(m.Body))
	if err != nil {
		if streamCtx.Err() != nil {
			emitError(m.ID, 0, "aborted")
		} else {
			emitError(m.ID, 0, err.Error())
		}
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		emitError(m.ID, resp.StatusCode, readErrorText(resp))
		return
	}
	emit(map[string]any{"id": m.ID, "type": "head", "status": resp.StatusCode})
	buf := make([]byte, 32*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			emit(map[string]any{
				"id":    m.ID,
				"type":  "chunk",
				"bytes": buf[:n],
			})
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				emit(map[string]any{"id": m.ID, "type": "end"})
				return
			}
			if streamCtx.Err() != nil {
				emitError(m.ID, 0, "aborted")
				return
			}
			emitError(m.ID, 0, fmt.Sprintf("stream read failed: %v", readErr))
			return
		}
	}
}

func (s *service) handle(ctx context.Context, m inMsg) {
	attempts, timeout := 1, opTimeout
	if m.Retry {
		attempts, timeout = maxCloudAttempts, discoveryTimeout
	}
	switch m.Op {
	case "ping":
		emit(map[string]any{"id": m.ID, "type": "result", "ok": true})
	case "project":
		reqCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		project, err := s.ensureProject(reqCtx, attempts, normalizeEndpoint(m.Endpoint))
		if err != nil {
			emitError(m.ID, 0, err.Error())
			return
		}
		emit(map[string]any{"id": m.ID, "type": "result", "project": project})
	case "roster":
		reqCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		endpoint := normalizeEndpoint(m.Endpoint)
		project, err := s.ensureProject(reqCtx, attempts, endpoint)
		if err != nil {
			emitError(m.ID, 0, err.Error())
			return
		}
		raw, err := s.roster(reqCtx, attempts, endpoint, project)
		if err != nil {
			emitError(m.ID, 0, err.Error())
			return
		}
		emit(map[string]any{"id": m.ID, "type": "result", "raw": raw})
	case "quota":
		reqCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		endpoint := normalizeEndpoint(m.Endpoint)
		project, plan, err := s.ensureProjectWithPlan(reqCtx, attempts, endpoint)
		if err != nil {
			emitError(m.ID, 0, err.Error())
			return
		}
		raw, err := s.quota(reqCtx, attempts, endpoint, project)
		if err != nil {
			emitError(m.ID, 0, err.Error())
			return
		}
		res := map[string]any{"id": m.ID, "type": "result", "raw": raw}
		if plan != "" {
			res["plan"] = plan
		}
		emit(res)
	case "trajectory":
		if err := s.writeTrajectoryACL(ctx, m.TrajectoryID); err != nil {
			emitError(m.ID, 0, err.Error())
			return
		}
		emit(map[string]any{"id": m.ID, "type": "result", "ok": true})
	case "stream":
		s.handleStream(ctx, m)
	case "cancel":
		if cancel, ok := streamCancels.Load(m.Target); ok {
			cancel.(context.CancelFunc)()
		}
		emit(map[string]any{"id": m.ID, "type": "result", "ok": true})
	default:
		emitError(m.ID, 0, fmt.Sprintf("unknown op: %s", m.Op))
	}
}

func main() {
	roots := hostRoots()
	svc := &service{
		tokens:     &tokenManager{client: newOAuthClient(roots)},
		cloud:      newCloudClient(roots),
		aicode:     endpointFrom("", "AGY_DIRECT_AICODE_ENDPOINT", defaultAicodeEndpoint),
		projects:   make(map[string]*projectCall),
		aicodeDone: make(chan struct{}),
	}
	serve(func(m inMsg) { svc.handle(context.Background(), m) })
}
