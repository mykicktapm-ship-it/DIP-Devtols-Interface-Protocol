package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type DIPEvent struct {
	Source  string      `json:"source"`
	Type    string      `json:"type"`
	TS      int64       `json:"ts"`
	Payload interface{} `json:"payload"`
}

type ActionItem struct {
	ID        string `json:"id"`
	Intent    string `json:"intent"`
	CdpMethod string `json:"cdp_method"`
	Params    string `json:"params"`
	Status    string `json:"status"`
}

type ActiveTarget struct {
	URL   string `json:"url"`
	WSUrl string `json:"wsUrl"`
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
	if filename == "" { return }

	filePath := filepath.Join(StorageDir, filepath.Base(filename))
	fileData, err := os.ReadFile(filePath)
	if err != nil { http.Error(w, "File not found", 404); return }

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
		Source:  "static-cluster",
		Type:    "heap-graph",
		TS:      time.Now().Unix(),
		Payload: map[string]interface{}{
			"success":   graphResult["success"],
			"parsed":    graphResult["total_nodes_parsed"],
			"objects":   graphResult["objects"],
			"filename":  filename,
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
	if r.Method != http.MethodPost { return }
	id := r.URL.Query().Get("id")
	actionType := r.URL.Query().Get("type")
	mu.Lock()
	defer mu.Unlock()
	for i, item := range actionsQueue {
		if item.ID == id {
			if actionType == "approve" {
				actionsQueue[i].Status = "approved"
				actionsLog = append(actionsLog, actionsQueue[i])
			} else {
				actionsQueue[i].Status = "rejected"
			}
			actionsQueue = append(actionsQueue[:i], actionsQueue[i+1:]...)
			break
		}
	}
	fmt.Fprintf(w, `{"success": true}`)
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
	if r.Method != http.MethodPost { return }
	filename := r.URL.Query().Get("name")
	filePath := filepath.Join(StorageDir, filepath.Base(filename))
	out, err := os.Create(filePath)
	if err != nil { return }
	defer out.Close()
	io.Copy(out, r.Body)
}

func handleFileList(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	files, _ := os.ReadDir(StorageDir)
	w.Header().Set("Content-Type", "application/json")
	var names []string
	for _, f := range files { names = append(names, f.Name()) }
	json.NewEncoder(w).Encode(map[string][]string{"files": names})
}
