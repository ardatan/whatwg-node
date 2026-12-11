#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const metric = process.argv[3] ?? 'http_req_duration';
const stat = process.argv[4] ?? 'p(95)';

const data = JSON.parse(readFileSync(file, 'utf8'));
const values = data.metrics?.[metric]?.values;
if (!values) {
  console.error(`Metric ${metric} not found in ${file}`);
  process.exit(1);
}

const value = values[stat];
if (value == null) {
  console.error(`Stat ${stat} not found for ${metric}`);
  process.exit(1);
}

process.stdout.write(String(value));
