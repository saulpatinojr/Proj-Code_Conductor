import { r3Approve } from './r3-broker-command.js';

process.exitCode = await r3Approve(process.argv.slice(2));
