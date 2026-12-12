// A worker that builds cluster meshes for its page; see buildClusterMeshInWorker.
import { serveClusterBuilds } from './ClusterWorker';
import { meshoptSimplifier } from './meshopt';

serveClusterBuilds(globalThis, { simplifier: meshoptSimplifier() });
