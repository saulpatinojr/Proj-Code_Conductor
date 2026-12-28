import type { RunStore } from '@code-conductor/evidence';
import type { AgentResult, RepoMap, RunManifest } from '@code-conductor/schemas';

/**
 * Record a run's Repo Maps (#342 phase 3): a mapper seat returns its map in its
 * structured result, and the runtime stores it and binds the first stored map to the
 * manifest by digest. A mapper result with no map breaks the seat's output contract —
 * the map, not free text, is what the seat exists to return — so a completed result
 * without one is blocked rather than silently accepted. A map that cannot be stored
 * is recorded on its result and as a run event; the manifest then carries no reference
 * to it, and no other result is changed.
 */
export function recordRepoMaps(store: RunStore, runId: string, results: readonly AgentResult[], manifest: RunManifest): void {
  for (const result of results.filter((item) => item.role === 'mapper')) {
    if (!result.repoMap) {
      if (result.status === 'completed') {
        result.status = 'blocked';
        result.recommendation = 'changes_required';
        result.blockers = [...result.blockers, 'The mapper returned no Repo Map in its structured result; the mapper seat\'s output contract is the Repo Map in the Repo Map schema, not free text.'];
      }
      continue;
    }
    try {
      const map: RepoMap = { ...result.repoMap, runId };
      const stored = store.saveRepoMap(map);
      if (!manifest.repoMap) manifest.repoMap = { mapId: map.mapId, mapVersion: map.mapVersion, sha256: stored.sha256 };
      store.appendEvent({ at: new Date().toISOString(), runId, type: 'repo_map.recorded', message: `Stored Repo Map ${map.mapId} version ${map.mapVersion} from assignment ${result.assignmentId} (${map.entries.length} entries).`, data: { mapId: map.mapId, mapVersion: map.mapVersion, sha256: stored.sha256 } });
    } catch (error) {
      result.blockers = [...result.blockers, `The mapper's Repo Map could not be stored (${error instanceof Error ? error.message : String(error)}); it is not recorded as this run's map.`];
      try { store.appendEvent({ at: new Date().toISOString(), runId, type: 'repo_map.failed', message: `The Repo Map from assignment ${result.assignmentId} could not be stored (${error instanceof Error ? error.message : String(error)}).` }); } catch { /* Nothing more can be recorded. */ }
    }
  }
}
