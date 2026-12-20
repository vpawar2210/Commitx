#!/usr/bin/env node
import { runEntrypoint } from '../cli.js';

runEntrypoint(['push', ...process.argv.slice(2)]);
