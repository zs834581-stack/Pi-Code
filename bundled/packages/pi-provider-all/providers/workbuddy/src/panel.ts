/**
 * Interaction panel for WorkBuddy.
 *
 * One keyboard-driven entry point instead of four memorised slash commands:
 * pick a region, then switch model, sign in, sign out, refresh the catalog or
 * check in. Every screen is pi's own selector component (the one `/model` and
 * `/login` use), so navigation keys, cancel behaviour and rendering match the
 * rest of the app exactly.
 *
 * Switching a model here goes through `pi.setModel()`, the very call the
 * native `/model` command makes after you press Enter on an entry — the result
 * is identical, this panel only saves you the filtering step.
 *
 * The panel owns no state of its own: status, catalogs and credentials live in
 * the host callbacks, so a stale panel can never claim something the store
 * disagrees with.
 */

import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'

import type { WorkBuddyRegion } from './upstream.ts'

/**
 * A model as the panel lists it: upstream id plus the display name (which
 * already carries the credit multiplier, exactly like the `/model` entry).
 */
export interface PanelModel {
  readonly id: string
  readonly name: string
}

/** Sign-in facts the panel shows without opening anything. */
export interface PanelStatus {
  readonly signedIn: boolean
  readonly label?: string
}

/**
 * Everything the panel needs from the extension. Kept as callbacks so the
 * panel stays free of credential, catalog and provider-registration details.
 */
export interface PanelHost {
  readonly regions: readonly WorkBuddyRegion[]
  providerId(region: WorkBuddyRegion): string
  providerName(region: WorkBuddyRegion): string
  status(region: WorkBuddyRegion): Promise<PanelStatus>
  models(region: WorkBuddyRegion): Promise<readonly PanelModel[]>
  /** The model the session is on right now, if any. */
  current(): { provider: string; id: string } | undefined
  /** Switch the session to a model; returns false when auth is not ready. */
  switchTo(provider: string, modelId: string): Promise<boolean>
  /** Run the region's OAuth flow. Throws with a user-facing message on failure. */
  signIn(region: WorkBuddyRegion, report: (message: string) => void): Promise<void>
  signOut(region: WorkBuddyRegion): Promise<void>
  /** Re-fetch both catalogs; returns a one-line summary. */
  refresh(): Promise<string>
  /** Daily check-in (CN only); returns the upstream's own wording. */
  checkin(): Promise<string>
  /** Multi-line account/credit/check-in report. */
  describe(): Promise<string>
}

/** A menu row: what the user reads, and what it does. */
interface Row {
  readonly label: string
  readonly run: () => Promise<void>
}

const CLOSE = '关闭'
const BACK = '← 返回'
/**
 * Run the panel until the user closes it. Never throws for user input:
 * cancel (Esc) simply unwinds, and every action reports its own failure.
 */
export async function openWorkBuddyPanel(ui: ExtensionUIContext, host: PanelHost): Promise<void> {
  const statuses = new Map<WorkBuddyRegion, PanelStatus>()

  const refreshStatuses = async (): Promise<void> => {
    for (const region of host.regions) statuses.set(region, await host.status(region))
  }

  await refreshStatuses()

  const choose = async (
    title: string,
    rows: readonly Row[],
    cancelLabel: string = CLOSE,
  ): Promise<Row | undefined> => {
    const labels = uniqueLabels(rows.map(row => row.label))
    const picked = await ui.select(title, [...labels, cancelLabel])
    if (picked === undefined || picked === cancelLabel) return undefined
    const index = labels.indexOf(picked)
    return index < 0 ? undefined : rows[index]
  }

  const regionScreen = async (region: WorkBuddyRegion): Promise<void> => {
    const status = statuses.get(region) ?? { signedIn: false }
    const rows: Row[] = []

    if (status.signedIn) {
      const models = await host.models(region)
      rows.push({
        label: `切换模型（${models.length} 个）`,
        run: () => pickModel(ui, host, region, models),
      })
      rows.push({
        label: '账号状态 / 积分',
        run: async () => {
          ui.notify(await host.describe(), 'info')
        },
      })
      if (region === 'cn') {
        rows.push({
          label: '每日签到',
          run: async () => {
            try {
              ui.notify(await host.checkin(), 'info')
            } catch (error) {
              ui.notify(describeError('签到失败', error), 'error')
            }
          },
        })
      }
    } else {
      // An unsigned region lists no models on purpose: every request would
      // fail. Offering the picker anyway would just be a dead end.
      rows.push({
        label: '登录',
        run: async () => {
          await runSignIn(ui, host, region)
          await refreshStatuses()
        },
      })
    }

    if (status.signedIn) {
      rows.push({
        label: '重新登录',
        run: async () => {
          await runSignIn(ui, host, region)
          await refreshStatuses()
        },
      })
      rows.push({
        label: '退出登录',
        run: async () => {
          const yes = await ui.confirm('退出登录', `清除 ${host.providerName(region)} 的本地凭据？（不影响桌面端登录）`)
          if (!yes) return
          await host.signOut(region)
          await refreshStatuses()
          ui.notify(`${host.providerName(region)}: 已清除本地凭据`, 'info')
        },
      })
    }

    // The region screen loops so a sub-action returns here rather than dumping
    // the user out of the panel.
    for (;;) {
      const live = statuses.get(region) ?? status
      const title = `${host.providerName(region)} · ${live.signedIn ? live.label ?? '已登录' : '未登录'}`
      const row = await choose(title, rows, BACK)
      if (row === undefined) return
      await row.run()
      // A sign-in or sign-out changes which rows exist, so those leave this
      // screen; everything else stays and just re-renders.
      await refreshStatuses()
      const next = statuses.get(region)
      if (next === undefined || next.signedIn !== status.signedIn) return
    }
  }

  for (;;) {
    const current = host.current()
    const rows: Row[] = host.regions.map(region => {
      const status = statuses.get(region) ?? { signedIn: false }
      const mark = current?.provider === host.providerId(region) ? '✓ ' : ''
      const state = status.signedIn ? status.label ?? '已登录' : '未登录'
      return {
        label: `${mark}${host.providerName(region)} · ${state}`,
        run: () => regionScreen(region),
      }
    })

    rows.push({
      label: '刷新模型目录',
      run: async () => {
        ui.notify(await host.refresh(), 'info')
      },
    })

    const pick = await choose('WorkBuddy', rows)
    if (pick === undefined) return
    await pick.run()
    await refreshStatuses()
  }
}

/** Model picker: the region's catalog, current model marked, one keypress away. */
async function pickModel(
  ui: ExtensionUIContext,
  host: PanelHost,
  region: WorkBuddyRegion,
  models: readonly PanelModel[],
): Promise<void> {
  if (models.length === 0) {
    ui.notify(`${host.providerName(region)} 当前没有可用模型，试试「刷新模型目录」`, 'warning')
    return
  }
  const current = host.current()
  const provider = host.providerId(region)
  const rows = models.map(model => ({
    label: `${current?.provider === provider && current.id === model.id ? '✓ ' : ''}${modelLabel(model)}`,
    run: async () => {
      const ok = await host.switchTo(provider, model.id)
      ui.notify(
        ok ? `已切换到 ${modelLabel(model)}` : `无法切换到 ${model.id}：该区域尚未登录，请先登录`,
        ok ? 'info' : 'error',
      )
    },
  }))

  const picked = await pick(ui, `切换模型 · ${host.providerName(region)}`, rows)
  await picked?.run()
}

/** One sign-in attempt, with progress in the status bar and the browser opened. */
async function runSignIn(ui: ExtensionUIContext, host: PanelHost, region: WorkBuddyRegion): Promise<void> {
  try {
    await host.signIn(region, message => {
      ui.setStatus('workbuddy', message)
      ui.notify(message, 'info')
    })
    ui.notify(`${host.providerName(region)}: 登录成功`, 'info')
  } catch (error) {
    ui.notify(describeError('登录失败', error), 'error')
  } finally {
    ui.setStatus('workbuddy', undefined)
  }
}

function modelLabel(model: PanelModel): string {
  return model.name
}

/** Select from pre-labelled rows; returns undefined when the user cancels. */
async function pick(ui: ExtensionUIContext, title: string, rows: readonly Row[]): Promise<Row | undefined> {
  const labels = uniqueLabels(rows.map(row => row.label))
  const picked = await ui.select(title, labels)
  if (picked === undefined) return undefined
  const index = labels.indexOf(picked)
  return index < 0 ? undefined : rows[index]
}

/**
 * The selector matches on the label string, so duplicates would resolve to the
 * wrong row. Ids are unique per region, but display names are not.
 */
function uniqueLabels(labels: readonly string[]): string[] {
  const seen = new Map<string, number>()
  return labels.map(label => {
    const count = seen.get(label) ?? 0
    seen.set(label, count + 1)
    return count === 0 ? label : `${label} (${count + 1})`
  })
}

function describeError(prefix: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `${prefix}：${message}`
}
