import 'reflect-metadata';
import { startWorker } from './engine';

void startWorker().catch((error: unknown) => {
  console.error('Worker exited with an unrecoverable error:', error);
  process.exitCode = 1;
});
