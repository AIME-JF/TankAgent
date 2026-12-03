import type { AdminPlayer, Role, RoundResult, SessionAccount } from "../shared/protocol.js";

interface AdminPanelOptions {
  byId: <T extends HTMLElement = HTMLElement>(id: string) => T;
  request: <T>(path: string, method?: string, payload?: unknown) => Promise<T>;
  message: (id: string, value: string) => void;
  errorText: (error: unknown) => string;
  currentAccount: () => SessionAccount | null;
  updateTank: () => Promise<void>;
}

const roleNames: Record<Role, string> = { owner: "站点所有者", admin: "管理员", player: "玩家" };

export function installAdminPanel({ byId, request, message, errorText, currentAccount, updateTank }: AdminPanelOptions) {
  const dialog = byId<HTMLDialogElement>("admin");
  const playerRows = byId<HTMLTableSectionElement>("admin-player-rows");
  const roundRows = byId<HTMLTableSectionElement>("admin-round-rows");
  const search = byId<HTMLInputElement>("admin-search");
  const previous = byId<HTMLButtonElement>("admin-previous");
  const next = byId<HTMLButtonElement>("admin-next");
  const reset = byId<HTMLButtonElement>("admin-reset-arena");
  let tab: "players" | "rounds" = "players";
  let searchQuery = "";
  let cursors: (number | null)[] = [null];
  let nextCursor: number | null = null;
  let browsing = 0;
  let mutating = false;

  function controls(loading: boolean) {
    previous.disabled = loading || mutating || cursors.length === 1;
    next.disabled = loading || mutating || nextCursor === null;
    reset.disabled = mutating;
  }

  function empty(tbody: HTMLTableSectionElement, text: string) {
    const cell = tbody.insertRow().insertCell();
    cell.colSpan = 4;
    cell.className = "admin-detail";
    cell.textContent = text;
  }

  function action(cell: HTMLTableCellElement, title: string, run: () => void, danger = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = danger ? "button button-small button-danger" : "button button-small";
    button.textContent = title;
    button.addEventListener("click", run);
    cell.append(button);
  }

  async function mutate(path: string, method: "POST" | "PUT" | "DELETE", confirmation: string, success: string, payload?: unknown) {
    if (mutating || !window.confirm(confirmation)) return;
    mutating = true;
    controls(false);
    dialog.setAttribute("aria-busy", "true");
    message("admin-error", "");
    message("admin-status", "");
    try {
      await request(path, method, payload);
      message("admin-status", success);
      await Promise.all([load(), updateTank()]);
    } catch (error) {
      message("admin-error", errorText(error));
    } finally {
      mutating = false;
      controls(false);
      dialog.removeAttribute("aria-busy");
    }
  }

  function paintPlayers(players: AdminPlayer[]) {
    playerRows.replaceChildren();
    if (!players.length) empty(playerRows, "没有找到用户。");
    for (const player of players) {
      const row = playerRows.insertRow();
      const name = row.insertCell();
      name.textContent = player.username;
      const identity = document.createElement("small");
      const login = { feishu: "飞书", password: "普通账号", linked: "普通账号 + 飞书" }[player.login];
      identity.textContent = `${login} · #${player.id}`;
      name.append(identity);
      row.insertCell().textContent = roleNames[player.role];
      row.insertCell().textContent = player.tankName === null ? "—"
        : [player.tankName || "未命名", player.active ? "在场" : "已退场"].join(" · ");
      const actions = row.insertCell();
      actions.className = "admin-row-actions";
      if (currentAccount()?.role === "owner" && player.role !== "owner") {
        const admin = player.role === "player";
        const title = admin ? "设为管理员" : "撤销管理员";
        action(actions, title, () => {
          void mutate(`/api/admin/players/${player.id}/role`, "PUT", `确认对「${player.username}」执行「${title}」？`,
            `已对「${player.username}」执行「${title}」。`, { admin });
        });
        action(actions, "删除玩家", () => {
          void mutate(`/api/admin/players/${player.id}`, "DELETE",
            `删除玩家「${player.username}」？此操作会注销其会话，并删除账号、坦克、算法和个人战绩。删除后仍可重新注册。`,
            "玩家已删除。");
        }, true);
      }
      if (player.tankName !== null) action(actions, "删除坦克", () => {
        void mutate(`/api/admin/tanks/${player.id}`, "DELETE",
          `删除「${player.username}」的坦克和算法？已取得的战绩会保留。`, "坦克已删除。");
      }, true);
    }
  }

  function paintRounds(rounds: RoundResult[]) {
    roundRows.replaceChildren();
    if (!rounds.length) empty(roundRows, "暂无可清除的已结算战绩。");
    for (const round of rounds) {
      const row = roundRows.insertRow();
      row.insertCell().textContent = `第 ${round.round} 场`;
      row.insertCell().textContent = String(round.participants);
      row.insertCell().textContent = String(round.kills);
      action(row.insertCell(), "清除战绩", () => {
        void mutate(`/api/admin/rounds/${round.round}`, "DELETE",
          `清除第 ${round.round} 场的战绩？该场数据将从各榜单和策略版本统计移除，后续 Elo 将按剩余场次重算。`, `已清除第 ${round.round} 场战绩。`);
      }, true);
    }
  }

  async function load() {
    const current = ++browsing;
    const currentTab = tab;
    const tbody = currentTab === "players" ? playerRows : roundRows;
    const cursor = cursors.at(-1);
    const query = new URLSearchParams();
    if (cursor) query.set(currentTab === "players" ? "after" : "before", String(cursor));
    if (currentTab === "players" && searchQuery) query.set("search", searchQuery);
    nextCursor = null;
    controls(true);
    tbody.replaceChildren();
    empty(tbody, "正在读取…");
    message("admin-error", "");
    try {
      if (currentTab === "players") {
        const result = await request<{ players: AdminPlayer[]; next: number | null }>(`/api/admin/players?${query}`);
        if (current !== browsing) return;
        if (!result.players.length && cursors.length > 1) {
          cursors.pop();
          await load();
          return;
        }
        nextCursor = result.next;
        paintPlayers(result.players);
      } else {
        const result = await request<{ rounds: RoundResult[]; next: number | null }>(`/api/admin/rounds?${query}`);
        if (current !== browsing) return;
        if (!result.rounds.length && cursors.length > 1) {
          cursors.pop();
          await load();
          return;
        }
        nextCursor = result.next;
        paintRounds(result.rounds);
      }
    } catch (error) {
      if (current !== browsing) return;
      tbody.replaceChildren();
      message("admin-error", errorText(error));
    } finally {
      if (current === browsing) controls(false);
    }
  }

  function choose(nextTab: typeof tab) {
    tab = nextTab;
    cursors = [null];
    for (const item of ["players", "rounds"]) {
      byId(`admin-${item}`).hidden = item !== tab;
      byId(`admin-${item}-tab`).setAttribute("aria-pressed", String(item === tab));
    }
    message("admin-status", "");
    void load();
  }

  byId("admin-button").addEventListener("click", () => {
    const role = currentAccount()?.role;
    if (!role || role === "player") return;
    byId("admin-reset-controls").hidden = role !== "owner";
    byId("admin-role").textContent = roleNames[role];
    if (!dialog.open) dialog.showModal();
    choose("players");
  });
  byId("admin-players-tab").addEventListener("click", () => choose("players"));
  byId("admin-rounds-tab").addEventListener("click", () => choose("rounds"));
  reset.addEventListener("click", () => {
    if (currentAccount()?.role !== "owner") return;
    void mutate("/api/admin/arena/reset", "POST",
      "重置整个赛局？历史和当前场的战绩将永久清除，累计榜和近期榜清空，Elo 恢复初始分，比赛从第 1 场开始。账号、坦克策略和管理权限会保留。",
      "赛局已重置，现从第 1 场开始。", { confirm: true });
  });
  byId<HTMLFormElement>("admin-search-form").addEventListener("submit", event => {
    event.preventDefault();
    searchQuery = search.value.trim();
    choose("players");
  });
  next.addEventListener("click", () => {
    if (nextCursor === null) return;
    cursors.push(nextCursor);
    void load();
  });
  previous.addEventListener("click", () => {
    if (cursors.length <= 1) return;
    cursors.pop();
    void load();
  });
  return () => {
    if (tab !== "rounds") return;
    cursors = [null];
    if (dialog.open && !mutating) void load();
  };
}
