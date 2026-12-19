#include "alica_sim/PlanFiles.h"
#include "alica_sim/ConditionExpression.h"
#include "alica_sim/MatchConfig.h"

#include <dirent.h>
#include <sys/stat.h>
#include <yaml-cpp/yaml.h>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <deque>
#include <functional>
#include <map>
#include <utility>

namespace alica::sim
{

namespace
{

using Visit = std::function<bool(const std::string& path, const std::string& relative)>;
using DirId = std::pair<dev_t, ino_t>;

std::vector<std::string> sortedNames(const std::string& dir)
{
    std::vector<std::string> names;
    dirent** list = nullptr;
    const int n = scandir(dir.c_str(), &list, nullptr, alphasort);
    for (int i = 0; i < n; ++i) {
        std::string name = list[i]->d_name;
        if (name != "." && name != "..") {
            names.push_back(std::move(name));
        }
        free(list[i]);
    }
    free(list);
    return names;
}

bool walk(const std::string& dir, const std::string& relative, std::vector<DirId>& ancestors, const Visit& visit)
{
    struct stat st;
    if (stat(dir.c_str(), &st) != 0 || !S_ISDIR(st.st_mode)) {
        return false;
    }
    const DirId id{st.st_dev, st.st_ino};
    if (std::find(ancestors.begin(), ancestors.end(), id) != ancestors.end()) {
        throw ConfigError(dir + " is a symlink cycle; the engine's file search would never end");
    }
    ancestors.push_back(id);
    bool stop = false;
    for (const std::string& name : sortedNames(dir)) {
        const std::string path = dir + "/" + name;
        const std::string rel = relative.empty() ? name : relative + "/" + name;
        struct stat entry;
        if (stat(path.c_str(), &entry) != 0) {
            continue;
        }
        if (S_ISDIR(entry.st_mode)) {
            stop = walk(path, rel, ancestors, visit);
        } else if (S_ISREG(entry.st_mode)) {
            stop = visit(path, rel);
        }
        if (stop) {
            break;
        }
    }
    ancestors.pop_back();
    return stop;
}

bool walk(const std::string& folder, const Visit& visit)
{
    std::vector<DirId> ancestors;
    return walk(folder, "", ancestors, visit);
}

YAML::Node load(const std::string& path)
{
    try {
        return YAML::LoadFile(path);
    } catch (const YAML::Exception& e) {
        throw ConfigError("cannot parse " + path + ": " + e.what());
    }
}

struct Reference
{
    std::string file;
    int64_t id;
};

const std::set<std::string> kReferenceKeys{"abstractPlan", "condition", "inState", "inTransitions", "outState", "outTransitions", "parentPlan", "plan", "scope",
        "state", "subPlan", "subVariable", "synchronisation", "syncedTransitions", "task", "variable", "variables"};

void addReference(const YAML::Node& value, const std::string& key, const std::string& path, std::vector<Reference>& references)
{
    if (!value.IsScalar()) {
        return;
    }
    const std::string& s = value.Scalar();
    const size_t hash = s.find_last_of('#');
    if (hash == std::string::npos) {
        return;
    }
    const std::string id = s.substr(hash + 1);
    if (id.empty() || !std::all_of(id.begin(), id.end(), [](char c) { return std::isdigit(static_cast<unsigned char>(c)); }) || id.size() > 19) {
        throw ConfigError(path + ": '" + key + "' holds the malformed reference '" + s + "'");
    }
    std::string file = s.substr(0, hash);
    if (const size_t slash = file.find_last_of('/'); slash != std::string::npos) {
        file = file.substr(slash + 1);
    }
    if (!file.empty() && isPlanFile(file)) {
        references.push_back({file, std::stoll(id)});
    }
}

void scan(const YAML::Node& node, const std::string& path, std::vector<Reference>& references)
{
    if (node.IsSequence()) {
        for (const auto& item : node) {
            scan(item, path, references);
        }
        return;
    }
    if (!node.IsMap()) {
        return;
    }
    for (const auto& kv : node) {
        const std::string& key = kv.first.Scalar();
        const YAML::Node& value = kv.second;
        if (key == "taskPriorities" && value.IsMap()) {
            for (const auto& priority : value) {
                addReference(priority.first, key, path, references);
            }
        } else if (key == "annotatedPlans" && value.IsSequence()) {
            for (const auto& annotated : value) {
                if (annotated.IsMap() && annotated["activated"] && annotated["activated"].as<bool>(false)) {
                    addReference(annotated["plan"], "plan", path, references);
                }
            }
        } else if (kReferenceKeys.count(key) && value.IsScalar()) {
            addReference(value, key, path, references);
        } else if (kReferenceKeys.count(key) && value.IsSequence()) {
            for (const auto& item : value) {
                if (item.IsScalar()) {
                    addReference(item, key, path, references);
                } else {
                    scan(item, path, references);
                }
            }
        } else {
            scan(value, path, references);
        }
    }
}

void addRuntimeLibrary(const std::string& lib, std::set<std::string>& libraries)
{
    if (!lib.empty() && lib != kExpressionLibrary) {
        libraries.insert(lib);
    }
}

void collectPlanLibraries(const YAML::Node& doc, std::set<std::string>& libraries)
{
    const std::string planLib = doc["libraryName"] && doc["libraryName"].IsScalar() ? doc["libraryName"].Scalar() : "";
    addRuntimeLibrary(planLib, libraries);
    if (const YAML::Node pre = doc["preCondition"]; pre && pre.IsMap()) {
        const bool enabled = !pre["enabled"] || !pre["enabled"].IsScalar() || pre["enabled"].as<bool>(true);
        if (enabled) {
            const std::string condLib =
                    pre["libraryName"] && pre["libraryName"].IsScalar() && !pre["libraryName"].Scalar().empty() ? pre["libraryName"].Scalar() : planLib;
            addRuntimeLibrary(condLib, libraries);
        }
    }
    if (const YAML::Node rt = doc["runtimeCondition"]; rt && rt.IsMap()) {
        const std::string condLib =
                rt["libraryName"] && rt["libraryName"].IsScalar() && !rt["libraryName"].Scalar().empty() ? rt["libraryName"].Scalar() : planLib;
        addRuntimeLibrary(condLib, libraries);
    }
}

std::string extension(const std::string& file)
{
    return std::filesystem::path(file).extension().string();
}

} // namespace

bool isPlanFile(const std::filesystem::path& path)
{
    static const std::set<std::string> extensions{".pml", ".beh", ".pty", ".plh", ".tsk", ".cnd", ".rst"};
    return extensions.count(path.extension().string()) > 0;
}

std::vector<PlanFile> listFiles(const std::vector<std::string>& folders)
{
    std::vector<PlanFile> files;
    for (const std::string& folder : folders) {
        walk(folder, [&](const std::string& path, const std::string& relative) {
            files.push_back({relative, path});
            return false;
        });
    }
    return files;
}

std::string findPlanFile(const std::vector<std::string>& folders, const std::string& fileName)
{
    std::string found;
    for (const std::string& folder : folders) {
        const bool hit = walk(folder, [&](const std::string& path, const std::string& relative) {
            if (std::filesystem::path(relative).filename() == fileName) {
                found = path;
                return true;
            }
            return false;
        });
        if (hit) {
            return found;
        }
    }
    return {};
}

std::string findRoleSetFile(const std::vector<std::string>& folders, const std::string& roleSet)
{
    if (std::string file = findPlanFile(folders, roleSet + ".rst"); !file.empty()) {
        return file;
    }
    for (const std::string& folder : folders) {
        for (const std::string& name : sortedNames(folder)) {
            const std::string path = folder + "/" + name;
            struct stat st;
            if (extension(name) != ".rst" || stat(path.c_str(), &st) != 0 || !S_ISREG(st.st_mode)) {
                continue;
            }
            try {
                YAML::Node node = YAML::LoadFile(path);
                if (node["defaultRoleSet"] && node["defaultRoleSet"].as<bool>()) {
                    return path;
                }
            } catch (const YAML::Exception&) {
            }
        }
    }
    return {};
}

std::set<std::string> roleNames(const std::string& roleSetFile)
{
    std::set<std::string> names;
    for (const auto& role : load(roleSetFile)["roles"]) {
        if (role["name"]) {
            names.insert(role["name"].as<std::string>());
        }
    }
    return names;
}

std::set<std::string> planTreeLibraries(const std::vector<std::string>& folders, const std::string& masterPlan)
{
    std::set<std::string> libraries;
    std::deque<std::string> queue{masterPlan + ".pml"};
    std::set<std::string> seen{queue.front()};
    std::map<std::string, std::set<int64_t>> conditionIds;
    std::map<std::string, std::string> conditionFiles;
    while (!queue.empty()) {
        const std::string name = queue.front();
        queue.pop_front();
        const std::string path = findPlanFile(folders, name);
        if (path.empty()) {
            throw ConfigError("cannot find " + name + " in the plan tree of " + masterPlan);
        }
        const std::string ext = extension(name);
        if (ext == ".rst") {
            throw ConfigError(path + " is a role set, which a plan tree cannot reference");
        }
        if (ext == ".cnd") {
            conditionFiles[name] = path;
        }
        std::vector<Reference> references;
        const YAML::Node doc = load(path);
        scan(doc, path, references);
        if (ext == ".beh") {
            if (doc["libraryName"] && doc["libraryName"].IsScalar()) {
                addRuntimeLibrary(doc["libraryName"].Scalar(), libraries);
            }
        } else if (ext == ".pml") {
            collectPlanLibraries(doc, libraries);
        }
        for (const Reference& ref : references) {
            if (extension(ref.file) == ".plh") {
                throw ConfigError(path + " references the placeholder " + ref.file + ", and alica_sim does not support placeholder mappings");
            }
            if (extension(ref.file) == ".cnd") {
                conditionIds[ref.file].insert(ref.id);
            }
            if (seen.insert(ref.file).second) {
                queue.push_back(ref.file);
            }
        }
    }
    for (const auto& [name, path] : conditionFiles) {
        const std::set<int64_t>& ids = conditionIds[name];
        for (const auto& condition : load(path)["conditions"]) {
            if (condition["id"] && ids.count(condition["id"].as<int64_t>()) && condition["name"].as<std::string>("") != "DefaultCondition") {
                addRuntimeLibrary(condition["libraryName"].as<std::string>(""), libraries);
            }
        }
    }
    return libraries;
}

} // namespace alica::sim
