#!/usr/bin/env python3
"""生成 official 插件签名用的 Ed25519 密钥对（市场私钥 + 客户端公钥）。

用法::

    python scripts/generate_plugin_signing_key.py
    python scripts/generate_plugin_signing_key.py --json

输出（每行可直接复制到部署变量 / config.yml）::

    PLUGIN_SERVER_SIGNING_KEY=<base64 32 字节种子>      # 市场进程环境变量，务必保密
    plugins.market_public_key: <base64 32 字节公钥>      # 客户端 config.yml（可公开）

安全要点
--------
- 私钥只放市场服务器的环境变量；不要提交、不要写进客户端、不要放进插件包；
- 公钥由客户端**本地配置**（不通过网络获取），否则中间人可同时换包换公钥；
- 轮换密钥 = 重新生成 → 市场换私钥并重新标记 official → 客户端更新公钥；
- 生产环境（``PLUGIN_SERVER_ENV != dev``）不允许使用代码里的开发默认种子。
"""

from __future__ import annotations

import argparse
import base64
import json

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization


def generate() -> dict:
    private_key = Ed25519PrivateKey.generate()
    seed = private_key.private_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PrivateFormat.Raw,
        encryption_algorithm=serialization.NoEncryption(),
    )
    public_raw = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return {
        "private_key_b64": base64.b64encode(seed).decode("ascii"),
        "public_key_b64": base64.b64encode(public_raw).decode("ascii"),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成 Ed25519 official 签名密钥对")
    parser.add_argument("--json", action="store_true", help="只输出 JSON（脚本化用）")
    args = parser.parse_args(argv)

    keys = generate()
    if args.json:
        print(json.dumps(keys, ensure_ascii=False))
        return 0
    print("# 市场服务器（保密；PLUGIN_SERVER_SIGNING_KEY 环境变量）")
    print(f"PLUGIN_SERVER_SIGNING_KEY={keys['private_key_b64']}")
    print()
    print("# 客户端 config.yml（公开；plugins.market_public_key）")
    print(f"plugins:")
    print(f"  market_public_key: \"{keys['public_key_b64']}\"")
    print()
    print("# 提示：改完密钥后重启市场；已安装的客户端只有验签通过的新签名才继续 official。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
