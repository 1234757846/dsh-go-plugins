// DSGO BETTER · 虚拟机中心
// 跑在 DSH 引擎里（Node）。dsh-go App 只画 package.json 里声明的东西，点按时调这里。
// 状态全部来自 tools/vmctl.py 的真实探测：能跑就说能跑，不能跑就说清为什么。
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'local-dsgo-better'

const HERE = dirname(fileURLToPath(import.meta.url))
const CANDIDATES = [
  process.env.DSGO_BETTER_VMCTL,
  join(HERE, '..', 'tools', 'vmctl.py'),
  join(process.env.HOME ?? '', '.dsgo-better', 'vmctl.py'),
].filter(Boolean)
const VMCTL = CANDIDATES.find((p) => existsSync(p))

let cache = { at: 0, data: null }
let detail = null

function status(force = false) {
  if (!force && cache.data && Date.now() - cache.at < 30_000) return cache.data
  if (!VMCTL) return null
  try {
    const out = execFileSync('python3', [VMCTL, 'status', '--json'], { encoding: 'utf8', timeout: 20_000 })
    const data = JSON.parse(out)
    cache = { at: Date.now(), data }
    return data
  } catch {
    return null
  }
}

function vmctl(args, timeout = 25_000) {
  if (!VMCTL) throw new Error('找不到 vmctl.py')
  return execFileSync('python3', [VMCTL, ...args], { encoding: 'utf8', timeout })
}

function adbOnline() {
  try {
    const out = execFileSync('adb', ['devices'], { encoding: 'utf8', timeout: 6000 })
    return out.split('\n').slice(1).some((line) => /\tdevice\b/.test(line))
  } catch {
    return false
  }
}

function launchPkg(pkg) {
  if (!adbOnline()) return false
  try {
    execFileSync('adb', ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], {
      encoding: 'utf8',
      timeout: 9000,
    })
    return true
  } catch {
    return false
  }
}

function spaceDetail(id, st) {
  if (id === 'harmony') {
    const mm = st?.spaces?.find((s) => s.id === 'harmony')
    return {
      title: '鸿蒙空间',
      steps: [
        { label: 'MMSpace 已安装', status: mm?.trailing === '已安装' ? 'done' : 'todo', detail: mm?.trailing },
        { label: 'Android 12+ 关闭「限制子进程」', status: 'current', detail: '开发者选项 → 停止限制子进程' },
        { label: '启动空间，等首次准备完成', status: 'todo' },
        { label: '用 hdc 连接（可选）', status: 'todo', detail: 'adb forward tcp:6666 tcp:6666' },
      ],
      rows: [
        ['系统', 'OpenHarmony 7.0（开源鸿蒙）'],
        ['形态', '安卓里的独立空间，不是虚拟机'],
        ['Root', '不需要，原系统照常使用'],
        ['面板', 'com.mmspace.app'],
      ],
      note: '要连它的 shell：手机开启 ADB 后 adb forward tcp:6666 tcp:6666，再 hdc tconn 127.0.0.1:6666。不想手动开开发者选项，就把「停止限制子进程」这句发给我。',
      insert: '帮我检查手机能不能跑 MMSpace：需要 Android 12+ 并关闭「停止限制子进程」。',
    }
  }
  if (id === 'windows') {
    const inst = st?.spaces?.find((s) => s.id === 'windows')?.trailing
    return {
      title: 'Windows 空间',
      steps: [
        { label: '本机路线：装 Winlator（Wine + Box64）', status: 'current', detail: '不用 KVM，但只能跑部分程序' },
        { label: '真·Windows 11：KVM 主机', status: 'todo', detail: '电脑开 VT-x / 云主机开嵌套虚拟化' },
        { label: '手机端看画面', status: 'todo', detail: 'VNC 5900 或 RDP 3389' },
      ],
      rows: [
        ['本机 Winlator', inst ?? '未知'],
        ['真虚拟机', '需要 KVM（手机没有）'],
        ['建议配置', '8 GB 内存 / 80 GB 磁盘'],
        ['脚本', 'vm/provision/windows11-kvm.sh'],
      ],
      note: '手机没有硬件虚拟化，任何 App 都跑不了「真 Windows 虚拟机」。本机走 Winlator 兼容层，或者把 Windows 放到电脑/云主机上，手机只当显示器。',
      insert: '帮我在一台有 KVM 的 Linux 主机上装 Windows 11 虚拟机，用 DSGO BETTER 的 windows11-kvm.sh。',
    }
  }
  return {
    title: 'Linux 空间',
    steps: [
      { label: '装 QEMU（apt install qemu-system-x86）', status: 'todo' },
      { label: '选 TinyCore（17 MB）或 Alpine（60 MB）', status: 'done' },
      { label: '启动，VNC 看画面', status: 'todo', detail: 'vnc://127.0.0.1:5900' },
    ],
    rows: [
      ['方式', '纯软件模拟（TCG），不需要 KVM'],
      ['适合', '隔离跑脚本、学 Linux、验证虚拟机链路'],
      ['不适合', '跑 Windows（慢到没法用）'],
    ],
    note: '这是本机唯一能真跑起来的虚拟机。启动后等 1–3 分钟进桌面。',
    insert: '帮我在本机 QEMU 里启动一个 Linux 虚拟机。',
  }
}

function labPayload(st) {
  if (!st) {
    return {
      headline: '还读不到本机状态：先装好 Python3 和 vmctl.py（运行 install.sh 会自动处理）',
      hostRows: [['状态', '未知']],
      spaces: [],
      foot: 'DSGO BETTER · 虚拟机中心',
      tone: 'warn',
    }
  }
  const h = st.host
  return {
    headline: h.kvm
      ? '本机有 KVM，可以跑真虚拟机'
      : '本机没有 KVM：Windows / 鸿蒙 走各自的空间，Linux 用软件模拟',
    hostRows: [
      { label: '架构', value: h.arch },
      { label: '内存可用', value: `${h.memAvailMB} / ${h.memTotalMB} MB` },
      { label: '空闲磁盘', value: `${h.diskFreeGB} GB` },
      { label: 'KVM', value: h.kvm ? '可用' : '不可用' },
      { label: 'QEMU', value: h.qemu?.x86_64?.ok ? '已装' : '未装' },
    ],
    spaces: st.spaces ?? [],
    running: (st.running ?? []).filter((v) => v.alive).map((v) => v.name).join('、') || '没有运行中的虚拟机',
    foot: '点一行看这条路怎么走 · 数据来自本机实时探测',
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.strip('vm-strip', (scope, emit, caps) => {
      const zh = !String(caps?.locale ?? '').startsWith('en')
      const tick = () => {
        const st = status()
        const n = (st?.running ?? []).filter((v) => v.alive).length
        emit({
          text: st ? (n ? (zh ? `${n} 个虚拟机运行中` : `${n} VM running`) : (zh ? '鸿蒙 · Windows · Linux' : 'Harmony · Windows · Linux')) : (zh ? '虚拟机中心' : 'VM Lab'),
          icon: 'terminal',
          tone: n ? 'good' : undefined,
        })
      }
      tick()
      const timer = setInterval(tick, 120_000)
      return () => clearInterval(timer)
    })

    ctx.dshGo.on('open-vm', () => ({ open: 'panel:vmlab' }))

    ctx.dshGo.panel('vmlab', {
      view: () => ({
        type: 'stack',
        title: '虚拟机中心',
        children: [
          { type: 'callout', text: { $: 'data.headline' }, tone: { $: 'data.tone' } },
          { type: 'keyValue', items: { $: 'data.hostRows' } },
          { type: 'list', items: { $: 'data.spaces' } },
          { type: 'text', text: { $: 'data.running' }, tone: 'muted' },
          {
            type: 'actions',
            items: [
              { label: '重新检测', action: 'refresh', style: 'primary' },
              { label: '全部停止', action: 'stop' },
            ],
          },
          { type: 'text', text: { $: 'data.foot' }, tone: 'muted' },
        ],
      }),
      data: (scope, emit) => {
        emit(labPayload(status()))
        return () => {}
      },
      actions: {
        refresh: () => {
          cache = { at: 0, data: null }
          return { refresh: true, toast: '已重新检测' }
        },
        stop: () => {
          try {
            const out = JSON.parse(vmctl(['stop', '--json']))
            cache = { at: 0, data: null }
            const n = (out.stopped ?? []).length
            return { refresh: true, toast: n ? `已停止 ${n} 个` : '没有在跑的虚拟机' }
          } catch {
            return { toast: '停止失败，稍后再试' }
          }
        },
        'space:harmony': () => {
          detail = spaceDetail('harmony', status())
          return { open: 'panel:vmplan' }
        },
        'space:windows': () => {
          detail = spaceDetail('windows', status())
          return { open: 'panel:vmplan' }
        },
        'space:linux': () => {
          detail = spaceDetail('linux', status())
          return { open: 'panel:vmplan' }
        },
      },
    })

    ctx.dshGo.panel('vmplan', {
      view: () => ({
        type: 'stack',
        title: '这条路怎么走',
        children: [
          { type: 'steps', items: { $: 'data.steps' } },
          { type: 'keyValue', items: { $: 'data.rows' } },
          { type: 'callout', text: { $: 'data.note' }, tone: 'info' },
          {
            type: 'actions',
            items: [
              { label: '交给 AI 去做', action: 'delegate', style: 'primary' },
              { label: '回虚拟机中心', action: 'back' },
            ],
          },
        ],
      }),
      data: (scope, emit) => {
        emit(detail ?? { title: '提示', steps: [], rows: [], note: '先回虚拟机中心点一个空间。' })
        return () => {}
      },
      actions: {
        delegate: () => ({ insert: (detail?.insert ?? '帮我配置虚拟机环境。').slice(0, 2000) }),
        back: () => ({ open: 'panel:vmlab' }),
      },
    })
  })
}
