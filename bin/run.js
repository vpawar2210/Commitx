#!/usr/bin/env node
import { runEntrypoint } from '../cli.js';

runEntrypoint(['run', ...process.argv.slice(2)]);
