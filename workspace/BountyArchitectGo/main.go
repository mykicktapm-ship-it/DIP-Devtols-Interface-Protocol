package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type DIPEvent struct {
	Source  string      `json:"source"`
	Type    string      `json:"type"`
	TS      int64       `json:"ts"`
	Payload interface{} `json:"payload"`
}

type ActionItem struct {
	ID        string          `json:"id"`
	Intent    string          `json:"intent"`
	CdpMethod string          `json:"cdp_method"`
	Params    json.RawMessage `json:"params"`
	Status    string          `json:"status"`
	Response  json.RawMessage `json:"response,omitempty"`
	Error     string          `json:"error,omitempty"`
	TS        int64           `json:"ts,omitempty"`
}

type ActiveTarget struct {
	URL   string `json:"url"`
	WSUrl string `json:"wsUrl"`
}

var allowedCDPMethods = map[string]bool{
	"Runtime.evaluate":              true,
	"DOM.getDocument":               true,
	"Network.getResponseBody":       true,
	"Page.captureScreenshot":        true,
	"HeapProfiler.takeHeapSnapshot": true,
}

type cdpResponse struct {
	ID     int64           `json:"id"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  json.RawMessage `json:"error,omitempty"`
}

func executeCDP(method string, params json.RawMessage) (json.RawMessage, error) {
	if !allowedCDPMethods[method] {
		return nil, fmt.Errorf("CDP method %q is not allowed", method)
	}

	activeTargetMutex.RLock()
	wsURL := activeTarget.WSUrl
	activeTargetMutex.RUnlock()
	if wsURL == "" {
		return nil, fmt.Errorf("active CDP target is not selected")
	}

	if len(params) == 0 || strings.TrimSpace(string(params)) == "" || string(params) == "null" {
		params = json.RawMessage(`{}`)
	}
	if !json.Valid(params) {
		return nil, fmt.Errorf("invalid CDP params JSON")
	}

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		return nil, fmt.Errorf("connect CDP websocket: %w", err)
	}
	defer conn.Close()

	deadline := time.Now().Add(15 * time.Second)
	_ = conn.SetWriteDeadline(deadline)
	_ = conn.SetReadDeadline(deadline)

	const rpcID int64 = 1
	frame := map[string]interface{}{
		"id":     rpcID,
		"method": method,
		"params": params,
	}
	if err := conn.WriteJSON(frame); err != nil {
		return nil, fmt.Errorf("send CDP command: %w", err)
	}

	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return nil, fmt.Errorf("read CDP response: %w", err)
		}

		var response cdpResponse
		if err := json.Unmarshal(data, &response); err != nil {
			return nil, fmt.Errorf("decode CDP response: %w", err)
		}
		if response.ID != rpcID {
			continue
		}
		if len(response.Error) > 0 {
			return data, fmt.Errorf("CDP error: %s", string(response.Error))
		}
		return data, nil
	}
}

var (
	Port       = ":3000"
	StorageDir = "./storage/files"

	mu           sync.Mutex
	actionsQueue = []ActionItem{}
	actionsLog   = []ActionItem{}
	eventBus     = []DIPEvent{}

	activeTarget      ActiveTarget
	activeTargetMutex sync.RWMutex
)

func main() {
	os.MkdirAll(StorageDir, 0755)

	http.HandleFunc("/api/cdp/targets", handleCdpTargets)
	http.HandleFunc("/api/cdp/select", handleCdpSelect)
	http.HandleFunc("/api/cdp/active", handleCdpActive)

	http.HandleFunc("/api/events", handleEventBus)
	http.HandleFunc("/api/burp/events", handleBurpEvents)
	http.HandleFunc("/api/burp/import", handleBurpImport)
	http.HandleFunc("/api/llm/context", handleLLMContext)
	http.HandleFunc("/api/actions/queue", handleActionsQueue)
	http.HandleFunc("/api/actions/approve", handleActionApprove)
	http.HandleFunc("/api/actions/log", handleActionsLog)
	http.HandleFunc("/api/files/save", handleFileSave)
	http.HandleFunc("/api/files/list", handleFileList)

	http.HandleFunc("/api/heap/trigger", handleHeapTrigger)
	http.HandleFunc("/api/heap/analyze-file", handleHeapAnalyzeFile)

	http.Handle("/", http.FileServer(http.Dir("./dist")))

	fmt.Printf("[+] DIP Core Server запущен на http://127.0.0.1%s\n", Port)
	http.ListenAndServe(Port, nil)
}

func handleCdpTargets(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	resp, err := http.Get("http://127.0.0.1:9222/json")
	if err != nil {
		http.Error(w, `{"error": "CDP Offline"}`, http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	var rawTargets []map[string]interface{}
	json.NewDecoder(resp.Body).Decode(&rawTargets)

	filteredTargets := []map[string]interface{}{}
	for _, t := range rawTargets {
		url, _ := t["url"].(string)
		// Исключаем управляющую панель DIP из списка отладки, оставляя только внешние сайты
		if !strings.Contains(url, ":3000") && t["type"] == "page" {
			filteredTargets = append(filteredTargets, t)
		}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(filteredTargets)
}

func handleCdpSelect(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var target ActiveTarget
	if err := json.NewDecoder(r.Body).Decode(&target); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	activeTargetMutex.Lock()
	activeTarget = target
	activeTargetMutex.Unlock()

	fmt.Printf("[+] Зафиксирована активная цель сессии: %s\n", target.URL)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]bool{"success": true})
}

func handleCdpActive(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	activeTargetMutex.RLock()
	defer activeTargetMutex.RUnlock()
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(activeTarget)
}

func handleEventBus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	mu.Lock()
	defer mu.Unlock()

	if r.Method == http.MethodPost {
		var incomingEvents []DIPEvent
		if err := json.NewDecoder(r.Body).Decode(&incomingEvents); err == nil {
			eventBus = append(eventBus, incomingEvents...)
			if len(eventBus) > 500 {
				eventBus = eventBus[len(eventBus)-500:]
			}
		}
		fmt.Fprintf(w, `{"success": true}`)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(eventBus)
}

func writeCors(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
	w.Header().Set("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
}

func appendEvents(events []DIPEvent) {
	mu.Lock()
	defer mu.Unlock()
	eventBus = append(eventBus, events...)
	if len(eventBus) > 500 {
		eventBus = eventBus[len(eventBus)-500:]
	}
}

func handleBurpEvents(w http.ResponseWriter, r *http.Request) {
	writeCors(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	events, err := decodeBurpEvents(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	appendEvents(events)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{"success": true, "count": len(events)})
}

func handleBurpImport(w http.ResponseWriter, r *http.Request) {
	writeCors(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	contentType := r.Header.Get("Content-Type")
	var events []DIPEvent
	var err error
	if strings.Contains(contentType, "application/json") {
		events, err = decodeBurpEvents(r.Body)
	} else {
		events, err = decodeBurpLogLines(r.Body)
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	appendEvents(events)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{"success": true, "count": len(events), "mode": "import"})
}

func handleLLMContext(w http.ResponseWriter, r *http.Request) {
	writeCors(w)
	mu.Lock()
	defer mu.Unlock()

	contextEvents := make([]DIPEvent, 0, len(eventBus))
	for _, event := range eventBus {
		contextEvents = append(contextEvents, redactEvent(event))
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"events":                  contextEvents,
		"approval_queue_required": true,
		"policy":                  "LLM may propose actions only; execution must go through /api/actions/queue and explicit approval.",
	})
}

func decodeBurpEvents(body io.Reader) ([]DIPEvent, error) {
	var raw interface{}
	if err := json.NewDecoder(body).Decode(&raw); err != nil {
		return nil, err
	}
	items := []interface{}{}
	switch v := raw.(type) {
	case []interface{}:
		items = v
	case map[string]interface{}:
		if nested, ok := v["events"].([]interface{}); ok {
			items = nested
		} else if nested, ok := v["items"].([]interface{}); ok {
			items = nested
		} else {
			items = append(items, v)
		}
	default:
		return nil, fmt.Errorf("unsupported Burp payload")
	}

	events := make([]DIPEvent, 0, len(items))
	for _, item := range items {
		if m, ok := item.(map[string]interface{}); ok {
			events = append(events, normalizeBurpEvent(m))
		}
	}
	return events, nil
}

func decodeBurpLogLines(body io.Reader) ([]DIPEvent, error) {
	data, err := io.ReadAll(body)
	if err != nil {
		return nil, err
	}
	lines := strings.Split(string(data), "\n")
	events := []DIPEvent{}
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Fields(line)
		if len(parts) < 2 {
			continue
		}
		events = append(events, normalizeBurpEvent(map[string]interface{}{
			"method":    parts[0],
			"url":       parts[1],
			"type":      "http-request",
			"timestamp": time.Now().Unix(),
		}))
	}
	return events, nil
}

func normalizeBurpEvent(raw map[string]interface{}) DIPEvent {
	payload := map[string]interface{}{}
	method := upperString(firstString(raw, "method", "requestMethod"))
	rawURL := firstString(raw, "url", "requestUrl", "host")
	status := firstValue(raw, "status", "statusCode")
	headers := redactValue(firstValue(raw, "headers", "requestHeaders", "responseHeaders"))
	bodyPreview := bodyPreview(firstString(raw, "body", "requestBody", "responseBody"))
	severity := firstString(raw, "severity", "issueSeverity")
	confidence := firstString(raw, "confidence", "issueConfidence")
	ts := eventTimestamp(firstValue(raw, "ts", "timestamp", "time"))
	eventType := firstString(raw, "type", "eventType")
	if eventType == "" {
		if severity != "" || confidence != "" || firstString(raw, "issueName", "name") != "" {
			eventType = "finding"
		} else if status != nil {
			eventType = "http-response"
		} else {
			eventType = "http-request"
		}
	}

	payload["method"] = method
	payload["url"] = redactString(rawURL)
	payload["normalized_url"] = normalizeURL(rawURL)
	payload["status"] = status
	payload["headers_metadata"] = headersMetadata(headers)
	payload["body_preview"] = bodyPreview
	payload["timestamp"] = ts
	payload["issue_severity"] = severity
	payload["issue_confidence"] = confidence
	payload["correlation_key"] = correlationKey(method, rawURL, ts, headers, bodyPreview)
	payload["raw_metadata"] = redactValue(raw)

	return DIPEvent{Source: "burp", Type: eventType, TS: ts, Payload: payload}
}

func firstValue(m map[string]interface{}, keys ...string) interface{} {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			return v
		}
	}
	return nil
}
func firstString(m map[string]interface{}, keys ...string) string {
	if v := firstValue(m, keys...); v != nil {
		return fmt.Sprint(v)
	}
	return ""
}
func upperString(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s)
}
func eventTimestamp(v interface{}) int64 {
	if v == nil {
		return time.Now().Unix()
	}
	switch t := v.(type) {
	case float64:
		return int64(t)
	case string:
		if parsed, err := time.Parse(time.RFC3339, t); err == nil {
			return parsed.Unix()
		}
	}
	return time.Now().Unix()
}

var jwtPattern = regexp.MustCompile(`eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`)
var secretKeyPattern = regexp.MustCompile(`(?i)(session[_-]?id|csrf|xsrf|token|jwt|authorization|cookie)`)

func redactEvent(event DIPEvent) DIPEvent { event.Payload = redactValue(event.Payload); return event }
func redactValue(v interface{}) interface{} {
	switch x := v.(type) {
	case map[string]interface{}:
		out := map[string]interface{}{}
		name, hasName := x["name"].(string)
		for k, val := range x {
			if secretKeyPattern.MatchString(k) || (hasName && k == "value" && secretKeyPattern.MatchString(name)) {
				out[k] = "[REDACTED]"
			} else {
				out[k] = redactValue(val)
			}
		}
		return out
	case []interface{}:
		out := make([]interface{}, len(x))
		for i, val := range x {
			out[i] = redactValue(val)
		}
		return out
	case string:
		return redactString(x)
	default:
		return v
	}
}
func redactString(s string) string { return jwtPattern.ReplaceAllString(s, "[REDACTED_JWT]") }
func bodyPreview(s string) string {
	s = redactString(s)
	if len(s) > 512 {
		return s[:512] + "…"
	}
	return s
}

func headersMetadata(headers interface{}) interface{} { return redactValue(headers) }

func normalizeURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	u.Fragment = ""
	q := u.Query()
	keys := make([]string, 0, len(q))
	for k := range q {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	sq := url.Values{}
	for _, k := range keys {
		sq[k] = q[k]
	}
	u.RawQuery = sq.Encode()
	return strings.ToLower(u.Scheme+"://"+u.Host) + u.EscapedPath() + func() string {
		if u.RawQuery != "" {
			return "?" + u.RawQuery
		}
		return ""
	}()
}
func hashAny(v interface{}) string {
	b, _ := json.Marshal(redactValue(v))
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])[:16]
}
func correlationKey(method, rawURL string, ts int64, headers interface{}, body string) string {
	window := ts / 5
	bodyHash := ""
	if body != "" {
		bodyHash = hashAny(body)
	}
	return strings.Join([]string{strings.ToUpper(method), normalizeURL(rawURL), fmt.Sprintf("%d", window), hashAny(headers), bodyHash}, "|")
}

func handleHeapTrigger(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	resp, err := http.Get("http://127.0.0.1:3005/trigger")
	if err != nil {
		http.Error(w, `{"error": "Translator Offline"}`, http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	io.Copy(w, resp.Body)
}

func handleHeapAnalyzeFile(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	filename := r.URL.Query().Get("name")
	if filename == "" {
		return
	}

	filePath := filepath.Join(StorageDir, filepath.Base(filename))
	fileData, err := os.ReadFile(filePath)
	if err != nil {
		http.Error(w, "File not found", 404)
		return
	}

	resp, err := http.Post("http://127.0.0.1:3006/analyze-graph", "application/json", bytes.NewBuffer(fileData))
	if err != nil {
		http.Error(w, "C++ Core Engine Cluster 3006 Offline", 502)
		return
	}
	defer resp.Body.Close()

	var graphResult map[string]interface{}
	json.NewDecoder(resp.Body).Decode(&graphResult)

	mu.Lock()
	eventBus = append(eventBus, DIPEvent{
		Source: "static-cluster",
		Type:   "heap-graph",
		TS:     time.Now().Unix(),
		Payload: map[string]interface{}{
			"success":  graphResult["success"],
			"parsed":   graphResult["total_nodes_parsed"],
			"objects":  graphResult["objects"],
			"filename": filename,
		},
	})
	mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]bool{"success": true})
}

func handleActionsQueue(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	mu.Lock()
	defer mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(actionsQueue)
}

func handleActionApprove(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if r.Method != http.MethodPost {
		return
	}
	id := r.URL.Query().Get("id")
	actionType := r.URL.Query().Get("type")

	mu.Lock()
	queueIndex := -1
	var action ActionItem
	for i, item := range actionsQueue {
		if item.ID == id {
			queueIndex = i
			action = item
			break
		}
	}
	if queueIndex == -1 {
		mu.Unlock()
		http.Error(w, `{"error": "action not found"}`, http.StatusNotFound)
		return
	}
	mu.Unlock()

	if actionType == "approve" {
		response, err := executeCDP(action.CdpMethod, action.Params)
		action.Response = response
		action.TS = time.Now().Unix()
		if err != nil {
			action.Status = "failed"
			action.Error = err.Error()
		} else {
			action.Status = "executed"
		}
	} else {
		action.Status = "rejected"
		action.TS = time.Now().Unix()
	}

	mu.Lock()
	if queueIndex < len(actionsQueue) && actionsQueue[queueIndex].ID == id {
		actionsQueue = append(actionsQueue[:queueIndex], actionsQueue[queueIndex+1:]...)
	} else {
		for i, item := range actionsQueue {
			if item.ID == id {
				actionsQueue = append(actionsQueue[:i], actionsQueue[i+1:]...)
				break
			}
		}
	}
	if actionType == "approve" {
		actionsLog = append(actionsLog, action)
	}
	mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{"success": true, "status": action.Status, "error": action.Error})
}

func handleActionsLog(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	mu.Lock()
	defer mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(actionsLog)
}

func handleFileSave(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if r.Method != http.MethodPost {
		return
	}
	filename := r.URL.Query().Get("name")
	filePath := filepath.Join(StorageDir, filepath.Base(filename))
	out, err := os.Create(filePath)
	if err != nil {
		return
	}
	defer out.Close()
	io.Copy(out, r.Body)
}

func handleFileList(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	files, _ := os.ReadDir(StorageDir)
	w.Header().Set("Content-Type", "application/json")
	var names []string
	for _, f := range files {
		names = append(names, f.Name())
	}
	json.NewEncoder(w).Encode(map[string][]string{"files": names})
}
