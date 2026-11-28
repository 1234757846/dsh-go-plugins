#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DSGO BETTER · 虚拟机中心后端 (vmctl)

只做三件事：
  1. 体检：这台机器到底能不能跑虚拟机（KVM / 内存 / 磁盘 / QEMU / 架构）。
  2. 目录：每个模板需要什么、能在哪跑、缺什么。
  3. 驱动：能跑的在本机直接跑（QEMU 纯软件模拟 T0），要 KVM 的生成在主机上执行的安装命令。

设计原则：不假装。跑不了的就明确写「需要 KVM 主机」，并给出真实可执行的方案。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

HOME = Path(os.environ.get("DSGO_BETTER_HOME", Path.home() / ".dsgo-better"))
STATE = HOME / "vm"
RUN = STATE / "run"
MEDIA = STATE / "media"
DISK = STATE / "disk"
CFG = STATE / "config.json"

TEMPLATES = {
    "tinycore": {
        "name": "TinyCore Linux",
        "tier": "T0",
        "kind": "linux",
        "guest_arch": "x86_64",
        "needs": {"kvm": False, "memMB": 512, "diskMB": 0, "diskFreeGB": 1},
        "size": "17 MB",
        "why": "桌面级最小 Linux，纯软件模拟（TCG）也能在手机上跑，用来验证虚拟机链路、隔离跑脚本。",
        "sources": ["http://distro.ibiblio.org/tinycorelinux/15.x/x86/release/TinyCore-15.0.iso"],
        "source": "http://tinycorelinux.net/15.x/x86/release/TinyCore-15.0.iso",
        "run": "tcg",
    },
    "alpine": {
        "name": "Alpine Linux (virt)",
        "tier": "T0",
        "kind": "linux",
        "guest_arch": "x86_64",
        "needs": {"kvm": False, "memMB": 512, "diskMB": 0, "diskFreeGB": 1},
        "size": "约 60 MB",
        "why": "服务器向的极简 Linux，串口控制台，适合在手机上跑长任务、当隔离沙箱。",
        "sources": ["https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.20/releases/x86/alpine-virt-3.20.3-x86.iso", "https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86/alpine-virt-3.20.3-x86.iso"],
        "source": "https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.20/releases/x86/alpine-virt-3.20.3-x86.iso",
        "run": "tcg",
    },
    "win11": {
        "name": "Windows 11",
        "tier": "T1",
        "kind": "windows",
        "guest_arch": "x86_64",
        "needs": {"kvm": True, "memMB": 8192, "diskMB": 65536, "diskFreeGB": 80},
        "size": "5.5 GB ISO + 64 GB 磁盘",
        "why": "必须有硬件虚拟化（VT-x/AMD-V）。手机没有 KVM，且空闲内存不够，只能装在电脑 / 云主机上；手机端做控制台（VNC / RDP）。",
        "source": "https://www.microsoft.com/software-download/windows11",
        "run": "kvm",
    },
    "win10-ltsc": {
        "name": "Windows 10 LTSC",
        "tier": "T1",
        "kind": "windows",
        "guest_arch": "x86_64",
        "needs": {"kvm": True, "memMB": 4096, "diskMB": 40960, "diskFreeGB": 60},
        "size": "4.7 GB ISO + 40 GB 磁盘",
        "why": "比 Win11 更省资源，老电脑 / 4 核 8 GB 的云主机就能跑。",
        "source": "https://learn.microsoft.com/lifecycle/products/windows-10-enterprise-ltsc-2021",
        "run": "kvm",
    },
    "openharmony": {
        "name": "OpenHarmony（开源鸿蒙）",
        "tier": "T2",
        "kind": "harmony",
        "guest_arch": "aarch64",
        "needs": {"kvm": True, "memMB": 4096, "diskMB": 16384, "diskFreeGB": 30},
        "size": "镜像约 2–6 GB（随 SDK 版本）",
        "why": "华为 HarmonyOS 闭源、绑定海思设备，任何虚拟机都装不了；能装的是开源的 OpenHarmony，官方在 DevEco Studio / OpenHarmony SDK 里提供 qemu-arm-linux 镜像。",
        "source": "https://www.openharmony.cn/",
        "run": "kvm",
    },
    "harmonyos": {
        "name": "华为 HarmonyOS",
        "tier": "T2",
        "kind": "harmony",
        "guest_arch": "aarch64",
        "needs": {"kvm": True, "memMB": 0, "diskMB": 0, "diskFreeGB": 0},
        "size": "无公开镜像",
        "why": "不可安装：闭源系统，没有公开的系统镜像，也没有可用的虚拟化授权。这不是配置问题，是拿不到安装介质。",
        "source": "",
        "run": "unsupported",
    },
}


def run(cmd, timeout=8):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except Exception as e:  # noqa: BLE001
        return 1, "", str(e)


def mem_info():
    total = avail = 0
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemTotal:"):
                total = int(line.split()[1]) // 1024
            elif line.startswith("MemAvailable:"):
                avail = int(line.split()[1]) // 1024
    except Exception:  # noqa: BLE001
        pass
    return total, avail


def disk_free_gb(path: Path):
    try:
        path.mkdir(parents=True, exist_ok=True)
        return round(shutil.disk_usage(path).free / 1024**3, 1)
    except Exception:  # noqa: BLE001
        return 0.0


def qemu_bins():
    out = {}
    for arch, binary in (("x86_64", "qemu-system-x86_64"), ("aarch64", "qemu-system-aarch64")):
        path = shutil.which(binary)
        out[arch] = {"path": path or "", "ok": bool(path)}
    return out


def kvm_ok():
    if not Path("/dev/kvm").exists():
        return False, "没有 /dev/kvm（Android 上不开放硬件虚拟化）"
    if not os.access("/dev/kvm", os.R_OK | os.W_OK):
        return False, "/dev/kvm 存在但无权访问"
    return True, "可用"


def probe():
    total, avail = mem_info()
    kvm, kvm_why = kvm_ok()
    qemu = qemu_bins()
    cores = os.cpu_count() or 0
    host = {
        "arch": os.uname().machine,
        "cores": cores,
        "memTotalMB": total,
        "memAvailMB": avail,
        "diskFreeGB": disk_free_gb(STATE),
        "kvm": kvm,
        "kvmReason": kvm_why,
        "qemu": qemu,
        "platform": "android-proot" if Path("/system/bin").exists() or Path("/sdcard").exists() else "linux",
    }
    return host


def check_template(tpl, host):
    """返回 (能不能在本机跑, 原因列表)"""
    reasons = []
    if tpl["run"] == "unsupported":
        return False, ["没有公开系统镜像，任何环境都装不了"]
    if tpl["run"] == "kvm":
        if not host["kvm"]:
            reasons.append("本机没有 KVM")
        if host["memTotalMB"] < tpl["needs"]["memMB"]:
            reasons.append(f"内存不足（要 {tpl['needs']['memMB']} MB）")
        if host["diskFreeGB"] < tpl["needs"]["diskFreeGB"]:
            reasons.append(f"磁盘不足（要 {tpl['needs']['diskFreeGB']} GB）")
        if not host["qemu"].get(tpl["guest_arch"], {}).get("ok"):
            reasons.append(f"没有 qemu-system-{tpl['guest_arch']}")
        return (not reasons), reasons
    # T0：纯软件模拟
    if host["memAvailMB"] < tpl["needs"]["memMB"]:
        reasons.append(f"可用内存不足（要 {tpl['needs']['memMB']} MB，现在 {host['memAvailMB']} MB）")
    if host["diskFreeGB"] < tpl["needs"]["diskFreeGB"]:
        reasons.append(f"磁盘不足（要 {tpl['needs']['diskFreeGB']} GB）")
    if not host["qemu"].get(tpl["guest_arch"], {}).get("ok"):
        reasons.append("没有 qemu-system-x86_64（apt install qemu-system-x86）")
    return (not reasons), reasons


def running():
    RUN.mkdir(parents=True, exist_ok=True)
    out = []
    for pid_file in RUN.glob("*.pid"):
        vid = pid_file.stem
        info = {"id": vid, "pid": None, "alive": False, "since": None}
        try:
            info["pid"] = int(pid_file.read_text().strip())
            os.kill(info["pid"], 0)
            info["alive"] = True
        except Exception:  # noqa: BLE001
            pass
        tpl = TEMPLATES.get(vid, {})
        info["name"] = tpl.get("name", vid)
        info["tier"] = tpl.get("tier", "?")
        out.append(info)
    return out


def adb_devices():
    adb = shutil.which("adb")
    if not adb:
        return []
    rc, out, _ = run([adb, "devices"], timeout=6)
    if rc != 0:
        return []
    devs = []
    for line in out.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 2 and parts[1] in ("device", "offline", "unauthorized"):
            devs.append({"serial": parts[0], "state": parts[1]})
    return devs


def load_cfg():
    try:
        return json.loads(CFG.read_text())
    except Exception:  # noqa: BLE001
        return {}


def save_cfg(data):
    CFG.parent.mkdir(parents=True, exist_ok=True)
    CFG.write_text(json.dumps(data, ensure_ascii=False, indent=2))


def pkg_installed(pkg):
    """有 ADB 通道就问手机；没有就用上次的缓存。返回值 (是否安装|None, 来源)"""
    adb = shutil.which("adb")
    devs = adb_devices() if adb else []
    online = [d for d in devs if d["state"] == "device"]
    cfg = load_cfg()
    if not online:
        cached = cfg.get("packages", {}).get(pkg)
        return cached, "缓存" if cached is not None else "未知"
    rc, out, _ = run([adb, "-s", online[0]["serial"], "shell", "pm", "list", "packages", pkg], timeout=10)
    if rc != 0:
        cached = cfg.get("packages", {}).get(pkg)
        return cached, "缓存" if cached is not None else "未知"
    installed = pkg in out
    cfg.setdefault("packages", {})[pkg] = installed
    cfg["packagesAt"] = time.strftime("%Y-%m-%d %H:%M")
    save_cfg(cfg)
    return installed, "adb"


def spaces(host):
    """三个「空间」：鸿蒙（MMSpace）、Windows（Winlator / KVM 主机）、Linux（本机 TCG）"""
    mm_inst, mm_src = pkg_installed("com.mmspace.app")
    wl_inst, wl_src = pkg_installed("com.winlator")
    t0 = [t for t in TEMPLATES.values() if t["tier"] == "T0"]
    t0_ok = any(check_template(t, host)[0] for t in t0)
    return [
        {
            "id": "harmony",
            "title": "鸿蒙空间",
            "subtitle": "MMSpace · OpenHarmony 7.0（开源鸿蒙，安卓里跑，不用虚拟机）",
            "trailing": "已安装" if mm_inst else ("未安装" if mm_inst is False else "未知"),
            "icon": "phone",
            "tone": "good" if mm_inst else "warn",
            "action": "space:harmony",
        },
        {
            "id": "windows",
            "title": "Windows 空间",
            "subtitle": "本机 Winlator（Wine + Box64）或 KVM 主机上的真 Windows 11",
            "trailing": "已安装" if wl_inst else ("未安装" if wl_inst is False else "未知"),
            "icon": "computer",
            "tone": "good" if wl_inst else "warn",
            "action": "space:windows",
        },
        {
            "id": "linux",
            "title": "Linux 空间",
            "subtitle": "本机 QEMU 软件模拟（T0）",
            "trailing": "可跑" if t0_ok else "缺 QEMU",
            "icon": "terminal",
            "tone": "good" if t0_ok else "warn",
            "action": "space:linux",
        },
    ]


def status():
    host = probe()
    vms = []
    for vid, tpl in TEMPLATES.items():
        ok, reasons = check_template(tpl, host)
        vms.append({
            "id": vid,
            "name": tpl["name"],
            "tier": tpl["tier"],
            "guestArch": tpl["guest_arch"],
            "size": tpl["size"],
            "runnable": ok,
            "reasons": reasons,
            "why": tpl["why"],
            "source": tpl["source"],
        })
    return {"host": host, "templates": vms, "running": running(), "spaces": spaces(host), "stateDir": str(STATE)}


def vnc_display(vnc):
    """把 5900 / 127.0.0.1:0 / ip:port 统一成 QEMU 的 <ip>:<display>"""
    if not vnc or vnc == "none":
        return "none"
    if vnc.isdigit():
        port = int(vnc)
        return f"127.0.0.1:{(port - 5900) if port >= 5900 else 0}"
    host, _, tail = vnc.rpartition(":")
    if not host:
        return f"127.0.0.1:{tail}"
    if tail.isdigit() and int(tail) >= 5900:
        return f"{host}:{int(tail) - 5900}"
    return f"{host}:{tail}"


def ensure_iso(tpl):
    MEDIA.mkdir(parents=True, exist_ok=True)
    urls = tpl.get("sources") or [tpl["source"]]
    name = urls[0].rsplit("/", 1)[-1]
    target = MEDIA / name
    if target.exists() and target.stat().st_size > 1024 * 1024:
        return target
    if not shutil.which("curl"):
        raise RuntimeError("没有 curl，无法下载镜像")
    last = ""
    for url in urls:
        rc, _, err = run(["curl", "-L", "--fail", "--max-time", "1800", "-o", str(target), url], timeout=1900)
        if rc == 0 and target.exists() and target.stat().st_size > 1024 * 1024:
            return target
        last = err or url
        target.unlink(missing_ok=True)
    raise RuntimeError(f"镜像下载失败：{last[:120]}")


def start(vid, mem=None, vnc=None):
    if vid not in TEMPLATES:
        raise SystemExit(f"未知模板：{vid}")
    tpl = TEMPLATES[vid]
    host = probe()
    ok, reasons = check_template(tpl, host)
    if tpl["run"] == "unsupported":
        raise SystemExit("华为鸿蒙没有公开镜像，装不了；可改用 OpenHarmony 模板。")
    if not ok:
        raise SystemExit("本机跑不了：" + "；".join(reasons))

    RUN.mkdir(parents=True, exist_ok=True)
    for vm in running():
        if vm["id"] == vid and vm["alive"]:
            raise SystemExit(f"{tpl['name']} 已经在运行（pid {vm['pid']}）")

    if tpl["run"] == "tcg":
        iso = ensure_iso(tpl)
        mem = mem or tpl["needs"]["memMB"]
        disp = vnc_display(vnc)
        cmd = [
            host["qemu"][tpl["guest_arch"]]["path"],
            "-m", str(mem),
            "-smp", str(min(2, max(1, host["cores"] // 2))),
            "-cdrom", str(iso),
            "-boot", "d",
            "-machine", "pc",
            "-display", "none",
            "-vnc", disp,
            "-monitor", f"unix:{RUN/vid}.mon,server,nowait",
            "-serial", f"file:{RUN/vid}.log",
        ]
    else:
        raise SystemExit("KVM 模板请在主机上用 vm/provision/*.sh 安装；本命令只负责本机 T0 模拟。")

    log = (RUN / f"{vid}.qemu.log").open("ab")
    proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    (RUN / f"{vid}.pid").write_text(str(proc.pid))
    (RUN / f"{vid}.cmd").write_text(" ".join(cmd))
    time.sleep(1.2)
    if proc.poll() is not None:
        tail = read_log(vid, 6)
        raise SystemExit("QEMU 启动即退出：" + (" / ".join(tail) or "见 vm.log"))
    return {"id": vid, "pid": proc.pid, "cmd": " ".join(cmd), "vnc": vnc}


def stop(vid=None):
    stopped = []
    for vm in running():
        if not vm["alive"]:
            (RUN / f"{vm['id']}.pid").unlink(missing_ok=True)
            continue
        if vid and vm["id"] != vid:
            continue
        try:
            os.killpg(os.getpgid(vm["pid"]), signal.SIGTERM)
        except Exception:  # noqa: BLE001
            try:
                os.kill(vm["pid"], signal.SIGTERM)
            except Exception:  # noqa: BLE001
                pass
        stopped.append(vm["id"])
        (RUN / f"{vm['id']}.pid").unlink(missing_ok=True)
    return stopped


def read_log(vid, lines=20):
    p = RUN / f"{vid}.log"
    if not p.exists():
        return []
    try:
        text = p.read_text(errors="replace")
    except Exception:  # noqa: BLE001
        return []
    tail = [ln for ln in text.splitlines() if ln.strip()]
    return tail[-lines:]


def plan(vid):
    tpl = TEMPLATES.get(vid)
    if not tpl:
        raise SystemExit(f"未知模板：{vid}")
    host = probe()
    ok, reasons = check_template(tpl, host)
    if tpl["run"] == "tcg":
        return {"host": "本机", "ok": ok, "reasons": reasons,
                "steps": [f"下载 {tpl['name']}（{tpl['size']}）", f"qemu-system-{tpl['guest_arch']} -m {tpl['needs']['memMB']}", "手机上看画面用 VNC（vnc://127.0.0.1:5900）"]}
    if tpl["run"] == "unsupported":
        return {"host": "无", "ok": False, "reasons": ["没有公开镜像"],
                "steps": ["华为鸿蒙装不了；要体验请用 OpenHarmony 模板"]}
    script = "windows11-kvm.sh" if vid.startswith("win") else "openharmony-kvm.sh"
    return {"host": "KVM 主机（电脑 / 云服务器）", "ok": True, "reasons": [],
            "steps": [f"在主机上执行 vm/provision/{script}",
                      f"确保 {tpl['needs']['memMB']} MB 内存 / {tpl['needs']['diskFreeGB']} GB 空闲磁盘",
                      "手机端 dsh-go 加 SSH 主机，或用 VNC 客户端连 5900 端口"]}


def main():
    ap = argparse.ArgumentParser(prog="vmctl")
    ap.add_argument("cmd", choices=["status", "start", "stop", "log", "plan", "list", "install-qemu"])
    ap.add_argument("target", nargs="?")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--mem", type=int)
    ap.add_argument("--vnc", default="5900")
    ap.add_argument("--lines", type=int, default=20)
    a = ap.parse_args()

    try:
        if a.cmd in ("status", "list"):
            data = status()
            if a.json:
                print(json.dumps(data, ensure_ascii=False))
            else:
                h = data["host"]
                print(f"主机：{h['arch']} · {h['cores']} 核 · 内存 {h['memAvailMB']}/{h['memTotalMB']} MB · 空闲磁盘 {h['diskFreeGB']} GB")
                print(f"KVM：{'可用' if h['kvm'] else '不可用'}（{h['kvmReason']}）")
                for v in data["templates"]:
                    flag = "可跑" if v["runnable"] else "不了"
                    print(f"  [{v['tier']}] {v['name']:<28} {flag}  {'；'.join(v['reasons'])}")
        elif a.cmd == "start":
            print(json.dumps(start(a.target, a.mem, a.vnc), ensure_ascii=False))
        elif a.cmd == "stop":
            print(json.dumps({"stopped": stop(a.target)}, ensure_ascii=False))
        elif a.cmd == "log":
            print("\n".join(read_log(a.target or "tinycore", a.lines)) or "（还没有日志）")
        elif a.cmd == "plan":
            print(json.dumps(plan(a.target), ensure_ascii=False, indent=2))
        elif a.cmd == "install-qemu":
            print("需要 root：apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils")
    except SystemExit as e:
        if a.json:
            print(json.dumps({"error": str(e)}, ensure_ascii=False))
            sys.exit(1)
        print(str(e), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
