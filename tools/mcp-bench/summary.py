#!/usr/bin/env python3
"""Prints the table of a results file: summary.py [bench-results.jsonl]"""
import json
import sys

rows = [json.loads(line) for line in open(sys.argv[1] if len(sys.argv) > 1 else "bench-results.jsonl")]
print("condition  runs  success  right-tool-first  avg-calls  avg-input-tokens")
for condition in ("full", "compact"):
    mine = [r for r in rows if r["condition"] == condition]
    if mine:
        n = len(mine)
        print(f"{condition:9}  {n:4}  {sum(r['success'] for r in mine):3}/{n:<3}  {sum(r['right_tool_first'] for r in mine):3}/{n:<12}"
              f"  {sum(r['tool_calls'] for r in mine) / n:9.2f}  {sum(r['input_tokens'] for r in mine) / n:16.0f}")
