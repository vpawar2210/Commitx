#!/usr/bin/env node
import { runEntrypoint } from '../cli.js';

runEntrypoint(['commit', ...process.argv.slice(2)]);
