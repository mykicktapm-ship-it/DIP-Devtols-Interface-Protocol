#include <napi.h>
#include <json.hpp>
#include <string>
#include <vector>
#include <unordered_map>
#include <queue>

using json = nlohmann::json;

// Структуры для внутреннего представления графа V8
struct V8Node {
    size_t index;
    int type;
    std::string name;
    size_t id;
    size_t self_size;
    int edge_count;
    size_t first_edge_index;
};

struct RetainerPath {
    std::string object_name;
    std::string edge_name;
    size_t node_id;
};

Napi::Value AnalyzeGraph(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    std::string snapshotRaw = info[0].As<Napi::String>().Utf8Value();

    try {
        json dump = json::parse(snapshotRaw);
        
        // 1. Извлечение строк метаданных
        std::vector<std::string> strings;
        if (dump.contains("strings")) {
            for (auto& s : dump["strings"]) {
                strings.push_back(s.is_string() ? s.get<std::string>() : "");
            }
        }

        // 2. Чтение конфигурации полей из метаданных (Обычно размер ноды = 6 полей, ребра = 3)
        size_t node_fields_count = dump["snapshot"]["meta"]["node_fields"].size();
        size_t edge_fields_count = dump["snapshot"]["meta"]["edge_fields"].size();

        std::vector<size_t> nodes_array = dump["nodes"].get<std::vector<size_t>>();
        std::vector<size_t> edges_array = dump["edges"].get<std::vector<size_t>>();

        size_t total_nodes = nodes_array.size() / node_fields_count;
        std::vector<V8Node> nodes(total_nodes);

        // Индексы ключевых полей нод и ребер в метаданных V8
        size_t current_edge_idx = 0;
        for (size_t i = 0; i < total_nodes; ++i) {
            size_t base = i * node_fields_count;
            nodes[i].index = i;
            nodes[i].type = nodes_array[base + 0];
            size_t name_idx = nodes_array[base + 1];
            nodes[i].name = (name_idx < strings.size()) ? strings[name_idx] : "unknown";
            nodes[i].id = nodes_array[base + 2];
            nodes[i].self_size = nodes_array[base + 3];
            nodes[i].edge_count = nodes_array[base + 4];
            nodes[i].first_edge_index = current_edge_idx;
            
            current_edge_idx += (nodes[i].edge_count * edge_fields_count);
        }

        // 3. Карта обратных ссылок (To_Node -> From_Node_Index + Edge_Metadata)
        // Для быстрого поиска путей удержания (Retainer Tree)
        std::unordered_map<size_t, std::vector<std::pair<size_t, size_t>>> retainer_map; // to_node_id -> {from_node_index, edge_index}

        size_t edge_global_idx = 0;
        for (size_t i = 0; i < total_nodes; ++i) {
            for (int e = 0; e < nodes[i].edge_count; ++e) {
                size_t edge_base = edge_global_idx + (e * edge_fields_count);
                if (edge_base + 2 >= edges_array.size()) break;

                size_t to_node_target = edges_array[edge_base + 2]; // Смещение в массиве nodes
                size_t to_node_index = to_node_target / node_fields_count;
                
                if (to_node_index < total_nodes) {
                    size_t target_id = nodes[to_node_index].id;
                    retainer_map[target_id].push_back({i, edge_base});
                }
            }
            edge_global_idx += (nodes[i].edge_count * edge_fields_count);
        }

        // 4. Поиск целевых уязвимых объектов и трассировка вверх до корней
        Napi::Array resultArray = Napi::Array::New(env);
        int out_idx = 0;

        for (size_t i = 0; i < total_nodes; ++i) {
            // Сигнатурный анализ текстового содержимого объектов рантайма
            if (nodes[i].name.find("session_id") != std::string::npos || 
                nodes[i].name.find("auth_token") != std::string::npos ||
                nodes[i].name.find("jwt_") != std::string::npos) {

                Napi::Object obj = Napi::Object::New(env);
                obj.Set("id", Napi::Number::New(env, nodes[i].id));
                obj.Set("name", Napi::String::New(env, nodes[i].name));
                obj.Set("size", Napi::Number::New(env, nodes[i].self_size));

                // Трассировка дерева удерживающих ссылок (Retainers) вверх на 4 уровня
                Napi::Array pathArray = Napi::Array::New(env);
                size_t current_id = nodes[i].id;
                int depth = 0;

                while (depth < 4 && retainer_map.find(current_id) != retainer_map.end() && !retainer_map[current_id].empty()) {
                    // Берем первый удерживающий родительский контекст
                    auto parent_info = retainer_map[current_id][0]; 
                    size_t parent_node_idx = parent_info.first;
                    size_t edge_base_idx = parent_info.second;

                    size_t edge_name_idx = edges_array[edge_base_idx + 1];
                    std::string edge_prop_name = (edge_name_idx < strings.size()) ? strings[edge_name_idx] : "property";

                    Napi::Object step = Napi::Object::New(env);
                    step.Set("parent_object", Napi::String::New(env, nodes[parent_node_idx].name));
                    step.Set("via_property", Napi::String::New(env, edge_prop_name));
                    step.Set("parent_id", Napi::Number::New(env, nodes[parent_node_idx].id));
                    
                    pathArray.Set(depth++, step);
                    current_id = nodes[parent_node_idx].id;
                }

                obj.Set("retainer_path", pathArray);
                resultArray.Set(out_idx++, obj);
            }
        }

        Napi::Object finalRes = Napi::Object::New(env);
        finalRes.Set("success", Napi::Boolean::New(env, true));
        finalRes.Set("total_nodes_parsed", Napi::Number::New(env, total_nodes));
        finalRes.Set("objects", resultArray);
        return finalRes;

    } catch (const std::exception& e) {
        Napi::Object err = Napi::Object::New(env);
        err.Set("success", Napi::Boolean::New(env, false));
        err.Set("error", Napi::String::New(env, e.what()));
        return err;
    }
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set(Napi::String::New(env, "analyze"), Napi::Function::New(env, AnalyzeGraph));
    return exports;
}

NODE_API_MODULE(heap_analyzer, Init)
