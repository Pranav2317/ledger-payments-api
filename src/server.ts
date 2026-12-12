import { loadConfig } from './config.js';
import { closeOnSignal, startRuntime } from './runtime.js';

const rt = await startRuntime(loadConfig(), process.env.HOST ?? '127.0.0.1');
closeOnSignal(() => rt.close());
