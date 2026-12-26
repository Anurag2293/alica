#pragma once

#include "alica_sim/JsonWriter.h"

#include <engine/AlicaClock.h>
#include <yaml-cpp/yaml.h>

#include <any>
#include <cstdint>
#include <string>

namespace alica
{
class Blackboard;
}

namespace alica::sim
{

struct AgentSpec
{
    std::string team;
    int teamIndex;
    std::string name;
    int64_t id;
    int indexInTeam;
    YAML::Node params;
};

struct AgentPosition
{
    double x = 0.0;
    double y = 0.0;
};

struct MessageBusRules
{
    AlicaTime latency = AlicaTime::zero();
    AlicaTime jitter = AlicaTime::zero();
    double dropProbability = 0.0;
    double maxRange = 0.0; // 0 = unlimited range; > 0 = 2D Euclidean distance limit

    bool isDefault() const { return latency == AlicaTime::zero() && jitter == AlicaTime::zero() && dropProbability == 0.0 && maxRange == 0.0; }
};

class World
{
public:
    virtual ~World() = default;
    virtual std::string name() const = 0;
    virtual std::string rulesVersion() const = 0;
    virtual void configure(const YAML::Node& params, uint64_t seed) = 0;
    virtual std::any addAgent(const AgentSpec& spec) = 0;
    virtual void sense(AlicaTime now) = 0;
    virtual void step(AlicaTime now, AlicaTime dt) = 0;
    virtual bool finished() const = 0;
    virtual void writeHeader(JsonWriter& w) const = 0;
    virtual void writeFrame(JsonWriter& w) const = 0;
    virtual void writeResult(JsonWriter& w) const = 0;
};

// Optional extension interface for world plugins that publish scalar perception keys
// into each agent's global blackboard. Discovered via dynamic_cast so World's vtable
// remains ABI-compatible with existing plugins.
class BlackboardAwareWorld
{
public:
    virtual ~BlackboardAwareWorld() = default;
    virtual void attachBlackboard(int64_t agentId, alica::Blackboard& globalBlackboard) = 0;
};

// Optional extension interface for world plugins that define teammate message delivery
// rules (latency, jitter, packet drop, range limits) as part of their world rules version.
class MessageDeliveryWorld
{
public:
    virtual ~MessageDeliveryWorld() = default;
    virtual MessageBusRules messageBusRules() const = 0;
    virtual bool agentPosition(int64_t agentId, AgentPosition& out) const = 0;
};

using CreateWorldFn = World* (*) ();

} // namespace alica::sim

#define ALICA_SIM_WORLD_SYMBOL "alica_sim_create_world"
