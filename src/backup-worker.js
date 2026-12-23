// Makes one backup off the main thread (see Backups in backups.js).
import { parentPort, workerData } from 'node:worker_threads';
import { writeBackup } from './backups.js';

try {
  parentPort.postMessage({ made: writeBackup(workerData) });
} catch (err) {
  parentPort.postMessage({ error: err.message });
}
