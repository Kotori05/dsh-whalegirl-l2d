#!/usr/bin/env python3
"""从现有 `src/FishPet/Tools.cs` 生成 DSH 原生工具表（src/tool-schemas.js）。

任务书 §6.2 要求「保留 Tools.cs 作为工具定义和执行语义的主要来源」。手工抄一遍
中文描述容易出错、也会漂移，所以这里解析 C# 源码里的 `Tool(...)` 调用，把

    name / description / inputSchema / required

原样导出成 JS 表。描述里的动态片段按下表替换（只在 JS 侧有意义的部分）：

    BodyGuide                      -> "<运行时目录>/prompt/身体说明.md"
    GuideNote                      -> ""（运行时在线时会用 GET /tools 的版本覆盖）
    Labels(Outfit.Clothes)         -> 衣服标签列表
    Labels(Outfit.Accessories)     -> 配饰标签列表

用法：
    python scripts/gen-tool-schemas.py [--toolscs PATH] [--out PATH]

依赖：无（标准库）。Windows 路径用原生形式。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

DEFAULT_TOOLS = Path("..") / "deepfish-src" / "DeepFish-desktop-pet-main" / "src" / "FishPet" / "Tools.cs"
DEFAULT_OUT = Path("src") / "tool-schemas.js"

# 和 Model.cs 的 Outfit 保持一致（生成时只用于拼描述，不参与执行）。
CLOTHES = ["长裙", "胸口衣服", "脱鞋", "收起尾巴"]
ACCESSORIES = ["黑框眼镜", "单片眼镜", "钢盆", "兔牙"]

SUBSTITUTIONS = {
    "BodyGuide": '"<运行时目录>/prompt/身体说明.md"',
    "GuideNote": '""',
    "Labels(Outfit.Clothes)": json.dumps("、".join(CLOTHES), ensure_ascii=False),
    "Labels(Outfit.Accessories)": json.dumps("、".join(ACCESSORIES), ensure_ascii=False),
}


def find_calls(text: str, callee: str) -> list[str]:
    """返回每次 `callee(` 的实参字符串（不含括号）。"""
    calls = []
    for match in re.finditer(rf"\b{re.escape(callee)}\s*\(", text):
        start = match.end()
        depth = 1
        i = start
        in_string = False
        raw = False
        while i < len(text) and depth:
            ch = text[i]
            if in_string:
                if raw:
                    if text.startswith('"""', i):
                        raw = False
                        in_string = False
                        i += 3
                        continue
                elif ch == "\\":
                    i += 2
                    continue
                elif ch == '"':
                    in_string = False
            else:
                if text.startswith('"""', i):
                    raw = True
                    in_string = True
                    i += 3
                    continue
                if ch == '"':
                    in_string = True
                elif ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                    if depth == 0:
                        calls.append(text[start:i])
                        break
            i += 1
    return calls


def split_top_level(expr: str) -> list[str]:
    """按顶层逗号切分实参。"""
    parts, depth, i = [], 0, 0
    start = 0
    in_string = False
    raw = False
    while i < len(expr):
        ch = expr[i]
        if in_string:
            if raw:
                if expr.startswith('"""', i):
                    raw = False
                    in_string = False
                    i += 3
                    continue
            elif ch == "\\":
                i += 2
                continue
            elif ch == '"':
                in_string = False
        else:
            if expr.startswith('"""', i):
                raw, in_string = True, True
                i += 3
                continue
            if ch == '"':
                in_string = True
            elif ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth -= 1
            elif ch == "," and depth == 0:
                parts.append(expr[start:i].strip())
                start = i + 1
        i += 1
    tail = expr[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def unescape_cs(literal: str) -> str:
    """去引号并还原常见转义。"""
    out, i = [], 0
    while i < len(literal):
        ch = literal[i]
        if ch == "\\" and i + 1 < len(literal):
            nxt = literal[i + 1]
            mapping = {"n": "\n", "r": "\r", "t": "\t", '"': '"', "\\": "\\", "0": "\0"}
            if nxt in mapping:
                out.append(mapping[nxt])
                i += 2
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def parse_string_arg(expr: str) -> str | None:
    """解析一个 C# 字符串字面量（普通或 raw）。"""
    expr = expr.strip()
    if expr.startswith('"""'):
        if not expr.endswith('"""'):
            return None
        return expr[3:-3].strip("\r\n")
    if expr.startswith('"') and expr.endswith('"') and len(expr) >= 2:
        return unescape_cs(expr[1:-1])
    return None


def parse_description(expr: str, where: str) -> str:
    """把 C# 字符串拼接表达式变成 Python 字符串。"""
    parts = split_top_level_plus(expr)
    text = []
    for part in parts:
        part = part.strip()
        literal = parse_string_arg(part)
        if literal is not None:
            text.append(literal)
            continue
        if part in SUBSTITUTIONS:
            value = SUBSTITUTIONS[part]
            if value.startswith('"'):
                text.append(json.loads(value))
            else:
                text.append("")
            continue
        raise SystemExit(f"{where}: 不认识的描述片段 {part!r}；请先在 SUBSTITUTIONS 里补一条")
    return "".join(text)


def split_top_level_plus(expr: str) -> list[str]:
    """按顶层 `+` 切分。"""
    parts, depth, i, start = [], 0, 0, 0
    in_string = False
    raw = False
    while i < len(expr):
        ch = expr[i]
        if in_string:
            if raw:
                if expr.startswith('"""', i):
                    raw, in_string = False, False
                    i += 3
                    continue
            elif ch == "\\":
                i += 2
                continue
            elif ch == '"':
                in_string = False
        else:
            if expr.startswith('"""', i):
                raw, in_string = True, True
                i += 3
                continue
            if ch == '"':
                in_string = True
            elif ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth -= 1
            elif ch == "+" and depth == 0:
                parts.append(expr[start:i].strip())
                start = i + 1
        i += 1
    tail = expr[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--toolscs", type=Path, default=DEFAULT_TOOLS)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()

    source = args.toolscs.resolve()
    if not source.exists():
        print(f"找不到 {source}", file=sys.stderr)
        return 2
    text = source.read_text(encoding="utf-8")

    tools = []
    for call in find_calls(text, "Tool"):
        args_list = split_top_level(call)
        if len(args_list) < 3:
            continue
        name = parse_string_arg(args_list[0])
        if not name:
            continue
        description = parse_description(args_list[1], name)
        schema_expr = args_list[2].strip()
        schema_text = parse_string_arg(schema_expr)
        if schema_text is None:
            raise SystemExit(f"{name}: 读不出 inputSchema")
        # C# 的 Tool() 只传 properties；外层对象在这里补全（和 Tools.Tool 一致）。
        properties = json.loads(schema_text)
        required = []
        if len(args_list) >= 4:
            required = re.findall(r'"([^"]+)"', args_list[3])
        schema = {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": False,
        }
        tools.append({
            "name": name,
            "description": description,
            "inputSchema": schema,
        })

    if not tools:
        print("一个工具都没解析出来，检查 Tools.cs 结构", file=sys.stderr)
        return 1

    payload = json.dumps(tools, ensure_ascii=False, indent=2)
    out = args.out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        "/**\n"
        " * DSH 原生工具表 —— **自动生成，不要手改**。\n"
        " *\n"
        " * 来源：DeepFish `src/FishPet/Tools.cs`（工具定义与执行语义的唯一来源）。\n"
        " * 生成：`python scripts/gen-tool-schemas.py`（改了 Tools.cs 就重跑）。\n"
        " *\n"
        " * 说明：运行时在线时会用 `GET /tools` 的描述覆盖这里的文本，这份表保证\n"
        " * 「运行时没起来也有一套稳定的工具清单」，让模型不会因为桌宠没开就看到空工具列表。\n"
        " */\n\n"
        f"export const TOOL_SCHEMAS = {payload}\n\n"
        "export const TOOL_NAMES = TOOL_SCHEMAS.map((tool) => tool.name)\n",
        encoding="utf-8",
    )
    print(f"已生成 {out}（{len(tools)} 个工具）：{', '.join(t['name'] for t in tools)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
