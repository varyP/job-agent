import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { activePerson, type PersonContext } from "../person/context.js";
import { parseAgentManifest, type AgentManifestV2 } from "../person/manifest.js";
import { AGENT_ROOT, PROFILE_PATH } from "../paths.js";
import type { Profile } from "../types.js";

export type AgentManifest = AgentManifestV2;

export function loadAgentManifest(agentRoot: string = AGENT_ROOT): AgentManifest {
  const p = path.join(agentRoot, "agent.yaml");
  return parseAgentManifest(parseYaml(fs.readFileSync(p, "utf8")));
}

export function enforceAgentPolicy(person: PersonContext = activePerson()): void {
  const dirName = path.basename(person.paths.root);
  const m = loadAgentManifest(person.paths.root);
  if (m.id !== dirName || m.id !== person.id) {
    throw new Error(
      `Agent policy: manifest id "${m.id}" does not match person "${person.id}" (dir "${dirName}")`
    );
  }
  const profilePath = person.paths.profile || PROFILE_PATH;
  if (fs.existsSync(profilePath)) {
    const profile = parseYaml(fs.readFileSync(profilePath, "utf8")) as Profile;
    if (profile.agent_id !== m.id) {
      throw new Error(`Agent policy: profile.agent_id "${profile.agent_id}" !== manifest id "${m.id}"`);
    }
    if (profile.personal?.name !== person.expectedName) {
      throw new Error(
        `Agent policy: profile.personal.name "${profile.personal?.name}" !== expected "${person.expectedName}"`
      );
    }
  }
}
