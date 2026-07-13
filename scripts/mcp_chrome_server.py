import sys
import json
import requests
import websocket

CHROME_CDP_URL = "http://127.0.0.1:9222/json"

def get_target_ws_url():
    try:
        res = requests.get(CHROME_CDP_URL, timeout=2)
        tabs = res.json()
        active_tabs = [t for t in tabs if t.get('type') == 'page']
        if active_tabs:
            return active_tabs[0]['webSocketDebuggerUrl']
    except Exception:
        pass
    return None

def execute_cdp_command(method, params={}):
    ws_url = get_target_ws_url()
    if not ws_url:
        return {"error": "Браузер закрыт или вкладки не найдены. Откройте любую страницу."}
    try:
        ws = websocket.create_connection(ws_url, timeout=3)
        cmd_id = 1
        payload = {"id": cmd_id, "method": method, "params": params}
        ws.send(json.dumps(payload))
        response = ws.recv()
        ws.close()
        return json.loads(response)
    except Exception as e:
        return {"error": str(e)}

def get_tools_definition():
    return [
        {
            "name": "view_dom_tree",
            "description": "Получить текущую структуру DOM-дерева страницы для анализа скрытых фреймов, форм и параметров.",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "execute_javascript",
            "description": "Выполнить произвольный JS-код в контексте страницы (DevTools Console) для извлечения переменных или токенов.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": {"type": "string", "description": "Сырой JavaScript код для исполнения."}
                },
                "required": ["code"]
            }
        },
        {
            "name": "capture_page_screenshot",
            "description": "Сделать скриншот страницы в реальном времени для визуальной сверки состояния интерфейса.",
            "inputSchema": {"type": "object", "properties": {}}
        }
    ]

def main():
    while True:
        try:
            line = sys.stdin.readline()
            if not line:
                break
            
            request = json.loads(line)
            req_id = request.get("id")
            method = request.get("method")
            
            if method == "initialize":
                response = {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "isolated-chrome-cdp-mcp", "version": "1.0.0"}
                    }
                }
                sys.stdout.write(json.dumps(response) + "\n")
                sys.stdout.flush()
                
            elif method == "tools/list":
                response = {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"tools": get_tools_definition()}
                }
                sys.stdout.write(json.dumps(response) + "\n")
                sys.stdout.flush()
                
            elif method == "tools/call":
                params = request.get("params", {})
                tool_name = params.get("name")
                arguments = params.get("arguments", {})
                
                result_text = ""
                
                if tool_name == "view_dom_tree":
                    cdp_res = execute_cdp_command("Runtime.evaluate", {"expression": "document.documentElement.outerHTML", "returnByValue": True})
                    result_text = cdp_res.get("result", {}).get("result", {}).get("value", "Не удалось прочитать DOM.")
                    
                elif tool_name == "execute_javascript":
                    js_code = arguments.get("code", "")
                    cdp_res = execute_cdp_command("Runtime.evaluate", {"expression": js_code, "returnByValue": True})
                    result_text = json.dumps(cdp_res.get("result", {}).get("result", {}))
                    
                elif tool_name == "capture_page_screenshot":
                    cdp_res = execute_cdp_command("Page.captureScreenshot", {"format": "png"})
                    if "error" in cdp_res:
                        result_text = f"Ошибка скриншота: {cdp_res['error']}"
                    else:
                        result_text = "Скриншот успешно получен."
                
                response = {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": str(result_text)}]
                    }
                }
                sys.stdout.write(json.dumps(response) + "\n")
                sys.stdout.flush()
                
        except Exception as e:
            err_res = {"jsonrpc": "2.0", "error": {"code": -32603, "message": str(e)}}
            sys.stdout.write(json.dumps(err_res) + "\n")
            sys.stdout.flush()

if __name__ == "__main__":
    main()
