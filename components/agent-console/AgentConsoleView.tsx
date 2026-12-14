"use client";

/**
 * Agent 指挥台：单一入口，内部两个 tab —— 看板（任务阶段/测试/提交）与群聊（消息流）。
 * 两个视图的数据同源（mission / session family），只是呈现形态不同。
 */

import type { ComponentProps } from "react";
import { useI18n } from "@/hooks/useI18n";
import { MissionControlView } from "@/components/mission-control/MissionControlView";
import { GroupChatView } from "@/components/group-chat/GroupChatView";

type BoardProps = ComponentProps<typeof MissionControlView>;

export type AgentConsoleTab = "board" | "chat";

interface Props extends Omit<BoardProps, "onOpenSession"> {
  tab: AgentConsoleTab;
  onTabChange: (tab: AgentConsoleTab) => void;
  onOpenSession: (sessionId: string) => void;
}

export function AgentConsoleView({ tab, onTabChange, onOpenSession, ...boardProps }: Props) {
  const { t } = useI18n();
  const tabs: AgentConsoleTab[] = ["board", "chat"];

  return (
    <section className="ac-root" aria-label={t("agentConsole.title")}>
      <div className="ac-tabs" role="tablist" aria-label={t("agentConsole.title")}>
        {tabs.map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            className={tab === value ? "ac-tab is-active" : "ac-tab"}
            onClick={() => onTabChange(value)}
          >
            {t(`agentConsole.tab.${value}`)}
          </button>
        ))}
      </div>
      <div className={tab === "board" ? "ac-pane is-board" : "ac-pane is-chat"}>
        {tab === "board" ? (
          <MissionControlView {...boardProps} onOpenSession={onOpenSession} />
        ) : (
          <GroupChatView
            onOpenSession={onOpenSession}
            defaultCwd={boardProps.defaultCwd ?? null}
            onOpenAgents={boardProps.onOpenSettings ? () => boardProps.onOpenSettings!("agents") : undefined}
          />
        )}
      </div>
    </section>
  );
}
