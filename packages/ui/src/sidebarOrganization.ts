import type { UiSessionGroup, UiSessionSummary } from '@pidesktop/shared';

export interface SidebarPreferences {
  mode: 'grouped' | 'project';
  projectView: 'project' | 'timeline';
  sort: 'newest' | 'oldest';
  filter: 'all' | 'unread' | 'pinned';
  collapsed: string[];
  projectOrder: string[];
}

export interface SidebarProjectGroup {
  id: string;
  name: string;
  projects: string[];
}

export interface SidebarSectionLayout {
  compact?: boolean;
  collapsed: string[];
  heights: Record<string, number>;
  hidden: string[];
}

export interface SidebarSectionContribution {
  id: string;
  pluginId: string;
  title: string;
  viewId: string;
  order?: number;
  minHeight?: number;
  defaultHeight?: number;
  collapsible?: boolean;
}

export function createSidebarSectionRegistry() {
  const sections = new Map<string, SidebarSectionContribution>();
  return {
    register(contribution: SidebarSectionContribution): () => void {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(contribution.pluginId) || !contribution.viewId || !contribution.title.trim()) throw new Error('侧栏区域贡献无效');
      const key = `${contribution.pluginId}:${contribution.id}`;
      sections.set(key, { ...contribution, id: key, title: contribution.title.trim() });
      return () => { sections.delete(key); };
    },
    list(): SidebarSectionContribution[] {
      return [...sections.values()].sort((left, right) => (left.order ?? 1000) - (right.order ?? 1000) || left.id.localeCompare(right.id));
    },
  };
}

export type SidebarSession = UiSessionSummary & { workspace: string };

const PREFERENCES_KEY = 'pi-desktop.sidebar-organization.v1';
const PROJECT_GROUPS_KEY = 'pi-desktop.project-groups.v1';

function normalizePreferences(value: unknown): SidebarPreferences {
  const source = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  return {
    mode: source.mode === 'project' ? 'project' : 'grouped',
    projectView: source.projectView === 'timeline' ? 'timeline' : 'project',
    sort: source.sort === 'oldest' ? 'oldest' : 'newest',
    filter: source.filter === 'unread' || source.filter === 'pinned' ? source.filter : 'all',
    collapsed: Array.isArray(source.collapsed)
      ? [...new Set(source.collapsed.filter((id): id is string => typeof id === 'string' && id.length > 0))]
      : [],
    projectOrder: Array.isArray(source.projectOrder)
      ? [...new Set(source.projectOrder.filter((path): path is string => typeof path === 'string' && path.length > 0))]
      : [],
  };
}

/** Retain known positions while the workspace registry is still loading. */
export function mergeSidebarProjectOrder(saved: readonly string[], workspaces: readonly string[]): string[] {
  return [...new Set([...saved, ...workspaces])];
}

/** Reorder one visible section without moving the saved slots of other projects. */
export function reorderSidebarProjectPositions(saved: readonly string[], reordered: readonly string[]): string[] {
  const projects = sidebarProjectPaths(reordered, null);
  const keys = new Set(projects.map(sidebarWorkspaceKey));
  let index = 0;
  return sidebarProjectPaths([...saved, ...projects], null)
    .map(path => keys.has(sidebarWorkspaceKey(path)) ? projects[index++]! : path);
}

export function normalizeSidebarProjectGroups(value: unknown): SidebarProjectGroup[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  return value.flatMap((entry): SidebarProjectGroup[] => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const group = entry as Record<string, unknown>;
    if (typeof group.id !== 'string' || !/^[\w.-]{1,80}$/.test(group.id) || ids.has(group.id)) return [];
    if (typeof group.name !== 'string' || !group.name.trim() || group.name.trim().length > 80) return [];
    ids.add(group.id);
    return [{ id: group.id, name: group.name.trim(), projects: Array.isArray(group.projects) ? [...new Set(group.projects.filter((path): path is string => typeof path === 'string' && path.length > 0))] : [] }];
  });
}

export function readSidebarProjectGroups(storage?: Pick<Storage, 'getItem'>): SidebarProjectGroup[] {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(PROJECT_GROUPS_KEY);
    return normalizeSidebarProjectGroups(raw ? JSON.parse(raw) : []);
  } catch { return []; }
}

export function saveSidebarProjectGroups(groups: SidebarProjectGroup[], storage?: Pick<Storage, 'setItem'>): void {
  try { (storage ?? globalThis.localStorage)?.setItem(PROJECT_GROUPS_KEY, JSON.stringify(normalizeSidebarProjectGroups(groups))); } catch { /* Sidebar organization is cosmetic. */ }
}

export const SIDEBAR_SECTION_LAYOUT_KEY = 'pi-desktop.sidebar-sections.v1';
export const SIDEBAR_SECTION_IDS = ['loaded-sessions', 'recent-projects', 'project-groups', 'ungrouped-projects', 'unassigned-sessions'] as const;
export type SidebarSectionId = (typeof SIDEBAR_SECTION_IDS)[number];

export function normalizeSidebarSectionLayout(value: unknown): SidebarSectionLayout {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const heights = source.heights && typeof source.heights === 'object' && !Array.isArray(source.heights) ? source.heights as Record<string, unknown> : {};
  return {
    ...(source.compact === true ? { compact: true } : {}),
    collapsed: Array.isArray(source.collapsed) ? [...new Set(source.collapsed.filter((id): id is string => typeof id === 'string' && id.length > 0))] : [],
    heights: Object.fromEntries(Object.entries(heights).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 80 && entry[1] <= 1600)),
    hidden: Array.isArray(source.hidden) ? [...new Set(source.hidden.filter((id): id is SidebarSectionId => typeof id === 'string' && (SIDEBAR_SECTION_IDS as readonly string[]).includes(id)))] : [],
  };
}

export function readSidebarSectionLayout(storage?: Pick<Storage, 'getItem'>): SidebarSectionLayout {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(SIDEBAR_SECTION_LAYOUT_KEY);
    return normalizeSidebarSectionLayout(raw ? JSON.parse(raw) : undefined);
  } catch { return { collapsed: [], heights: {}, hidden: [] }; }
}

export function saveSidebarSectionLayout(layout: SidebarSectionLayout, storage?: Pick<Storage, 'setItem'>): boolean {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return false;
    target.setItem(SIDEBAR_SECTION_LAYOUT_KEY, JSON.stringify(normalizeSidebarSectionLayout(layout)));
    return true;
  } catch {
    /* Sidebar layout is cosmetic. */
    return false;
  }
}

export function assignProjectToGroup(groups: SidebarProjectGroup[], project: string, groupId: string | null): SidebarProjectGroup[] {
  const key = sidebarWorkspaceKey(project);
  return groups.map(group => ({ ...group, projects: group.projects.filter(path => sidebarWorkspaceKey(path) !== key).concat(group.id === groupId ? [project] : []) }));
}

/**
 * Drag placement for project groups: removes the project from every group, then
 * inserts it before/after an anchor member of the target group. A null anchor
 * appends to the end; a null groupId only removes (the ungrouped position
 * comes from the saved global project order).
 */
export function moveProjectToGroupPosition(groups: SidebarProjectGroup[], project: string, groupId: string | null, anchor: string | null, edge: 'before' | 'after'): SidebarProjectGroup[] {
  const key = sidebarWorkspaceKey(project);
  const cleaned = groups.map(group => ({ ...group, projects: group.projects.filter(path => sidebarWorkspaceKey(path) !== key) }));
  if (groupId === null) return cleaned;
  const anchorKey = anchor === null ? null : sidebarWorkspaceKey(anchor);
  return cleaned.map(group => {
    if (group.id !== groupId) return group;
    const projects = [...group.projects];
    const anchorIndex = anchorKey === null ? -1 : projects.findIndex(path => sidebarWorkspaceKey(path) === anchorKey);
    projects.splice(anchorIndex < 0 ? projects.length : anchorIndex + Number(edge === 'after'), 0, project);
    return { ...group, projects };
  });
}

/** Reorders a project group relative to an anchor group edge without mutating the input. */
export function moveSidebarProjectGroup(groups: readonly SidebarProjectGroup[], groupId: string, targetId: string, edge: 'before' | 'after'): SidebarProjectGroup[] {
  if (groupId === targetId) return [...groups];
  const sourceIndex = groups.findIndex(group => group.id === groupId);
  const targetIndex = groups.findIndex(group => group.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0) return [...groups];
  const next = groups.filter(group => group.id !== groupId);
  const anchorIndex = next.findIndex(group => group.id === targetId);
  next.splice(anchorIndex + Number(edge === 'after'), 0, groups[sourceIndex]!);
  return next;
}

export function groupSidebarProjects(projects: readonly string[], groups: SidebarProjectGroup[]): { groups: { id: string; name: string; projects: string[] }[]; ungrouped: string[] } {
  const available = new Map(sidebarProjectPaths(projects, null).map(project => [sidebarWorkspaceKey(project), project]));
  const claimed = new Set<string>();
  const grouped = groups.map(group => {
    const members = group.projects.flatMap(path => {
      const key = sidebarWorkspaceKey(path);
      const project = available.get(key);
      if (!project || claimed.has(key)) return [];
      claimed.add(key);
      return [project];
    });
    return { id: group.id, name: group.name, projects: members };
  });
  return { groups: grouped, ungrouped: [...available].filter(([key]) => !claimed.has(key)).map(([, path]) => path) };
}

/** Navigation may update the workspace MRU; explicit sidebar positions stay put. */
export function orderSidebarProjects(workspaces: readonly string[], saved: readonly string[], pinned: ReadonlySet<string>): string[] {
  const available = new Map(sidebarProjectPaths(workspaces, null).map(path => [sidebarWorkspaceKey(path), path]));
  const ordered = mergeSidebarProjectOrder(saved, workspaces)
    .map(path => available.get(sidebarWorkspaceKey(path)))
    .filter((path): path is string => path !== undefined);
  const sections = splitSidebarProjects(ordered, pinned);
  return [...sections.pinned, ...sections.unpinned];
}

/** Compare Windows workspace aliases without treating POSIX paths as case-insensitive. */
export function sidebarWorkspaceKey(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:(?:\/|$)/i.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
}

/** The default working directory holds conversations that have no selected project. */
export function isConversationWorkspace(workspace: string, conversationWorkspaces: readonly string[]): boolean {
  const key = sidebarWorkspaceKey(workspace);
  return conversationWorkspaces.some(path => sidebarWorkspaceKey(path) === key);
}

export function sidebarProjectPaths(workspaces: readonly string[], defaultWorkspace: string | null, conversationWorkspaces: readonly string[] = []): string[] {
  const defaultKey = defaultWorkspace === null ? null : sidebarWorkspaceKey(defaultWorkspace);
  const hidden = new Set(conversationWorkspaces.map(sidebarWorkspaceKey));
  const seen = new Set<string>();
  return workspaces.filter((workspace) => {
    const key = sidebarWorkspaceKey(workspace);
    if (key === defaultKey || hidden.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Pinning changes sections without changing the saved position within the project list. */
export function splitSidebarProjects(workspaces: readonly string[], pinned: ReadonlySet<string>): {
  pinned: string[];
  unpinned: string[];
} {
  const pinnedKeys = new Set([...pinned].map(sidebarWorkspaceKey));
  const sections = { pinned: [] as string[], unpinned: [] as string[] };
  for (const workspace of sidebarProjectPaths(workspaces, null)) {
    (pinnedKeys.has(sidebarWorkspaceKey(workspace)) ? sections.pinned : sections.unpinned).push(workspace);
  }
  return sections;
}

export function readSidebarPreferences(storage?: Pick<Storage, 'getItem'>): SidebarPreferences {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(PREFERENCES_KEY);
    return normalizePreferences(raw ? JSON.parse(raw) : undefined);
  } catch {
    return normalizePreferences(undefined);
  }
}

export function saveSidebarPreferences(
  value: SidebarPreferences,
  storage?: Pick<Storage, 'setItem'>,
): void {
  try {
    (storage ?? globalThis.localStorage)?.setItem(PREFERENCES_KEY, JSON.stringify(normalizePreferences(value)));
  } catch {
    // An unavailable or full preference store must not block sidebar navigation.
  }
}

/** Projects pinned to the top of the sidebar's project list (Codex-style). */
const PINNED_PROJECTS_KEY = 'pi-desktop.pinned-projects.v1';

export function readPinnedProjects(storage?: Pick<Storage, 'getItem'>): string[] {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(PINNED_PROJECTS_KEY);
    const value = raw ? JSON.parse(raw) : undefined;
    return Array.isArray(value)
      ? [...new Set(value.filter((path): path is string => typeof path === 'string' && path.length > 0))]
      : [];
  } catch {
    return [];
  }
}

export function savePinnedProjects(paths: string[], storage?: Pick<Storage, 'setItem'>): void {
  try {
    (storage ?? globalThis.localStorage)?.setItem(PINNED_PROJECTS_KEY, JSON.stringify(paths));
  } catch {
    // Pinning is cosmetic; ignore unavailable storage.
  }
}

/** Remove the legacy renderer-only pin store after migration to workspace.json. */
export function clearPinnedProjects(storage?: Pick<Storage, 'removeItem'>): void {
  try {
    (storage ?? globalThis.localStorage)?.removeItem(PINNED_PROJECTS_KEY);
  } catch {
    // Migration cleanup is best effort.
  }
}


export function collectSidebarSessions(
  workspacePaths: string[],
  sessionsByWorkspace: Record<string, UiSessionSummary[]>,
): SidebarSession[] {
  const seen = new Set<string>();
  const sessions: SidebarSession[] = [];
  for (const workspace of workspacePaths) {
    for (const session of sessionsByWorkspace[workspace] ?? []) {
      if (seen.has(session.path)) continue;
      seen.add(session.path);
      sessions.push({ ...session, workspace });
    }
  }
  return sessions;
}

export function selectSidebarSessions(
  sessions: SidebarSession[],
  options: {
    archived: boolean;
    filter: SidebarPreferences['filter'];
    sort: SidebarPreferences['sort'];
  },
): SidebarSession[] {
  return sessions
    .filter((session) => Boolean(session.archived) === options.archived
      && (options.filter !== 'unread' || session.unread)
      && (options.filter !== 'pinned' || session.pinned))
    .map((session, index) => ({ session, index, time: Date.parse(session.modified), created: Date.parse(session.created ?? '') }))
    .sort((left, right) => {
      // zcode two-tier ordering (taskListOrdering): running conversations float to the
      // top as one tier and that tier NEVER reads modified — concurrent runs bump it
      // on every turn boundary and would swap rows mid-stream. Creation time is the
      // stable key; entries without it keep insertion order.
      const leftRunning = left.session.runtime?.phase === 'running';
      const rightRunning = right.session.runtime?.phase === 'running';
      if (leftRunning !== rightRunning) return leftRunning ? -1 : 1;
      if (leftRunning) {
        const leftCreated = Number.isFinite(left.created);
        const rightCreated = Number.isFinite(right.created);
        if (leftCreated !== rightCreated) return leftCreated ? -1 : 1;
        if (leftCreated && left.created !== right.created) return right.created - left.created;
        return left.index - right.index;
      }
      const leftValid = Number.isFinite(left.time);
      const rightValid = Number.isFinite(right.time);
      if (leftValid !== rightValid) return leftValid ? -1 : 1;
      if (leftValid && left.time !== right.time) {
        return options.sort === 'oldest' ? left.time - right.time : right.time - left.time;
      }
      return left.index - right.index;
    })
    .map(({ session }) => session);
}

/** Running work and unseen results stay reachable when their project is folded. */
export function isSessionOngoingOrUnread(session: UiSessionSummary): boolean {
  const phase = session.runtime?.phase;
  return Boolean(session.unread || session.runtime?.subagentRunning
    || phase === 'running' || phase === 'waiting-input' || phase === 'waiting-approval');
}

/** How long a conversation the user just left keeps its row in a folded project. */
export const RECENTLY_VIEWED_GRACE_MS = 5000;

/**
 * Advances the "just viewed" linger map (session path → expiry timestamp). Paths that were
 * being viewed and no longer are start a grace period; paths viewed again or past their
 * expiry drop out. Returns the same map instance when nothing changed.
 */
export function advanceRecentlyViewed(
  lingering: ReadonlyMap<string, number>,
  previousViewing: readonly string[],
  viewing: readonly string[],
  now: number,
  graceMs = RECENTLY_VIEWED_GRACE_MS,
): ReadonlyMap<string, number> {
  const current = new Set(viewing);
  const next = new Map<string, number>();
  let changed = false;
  for (const [path, expiresAt] of lingering) {
    if (current.has(path) || expiresAt <= now) { changed = true; continue; }
    next.set(path, expiresAt);
  }
  for (const path of previousViewing) {
    if (current.has(path) || next.get(path) === now + graceMs) continue;
    next.set(path, now + graceMs);
    changed = true;
  }
  return changed ? next : lingering;
}

/** Keep the existing order; pagination applies only to ordinary conversations. */
export function selectProjectSessionRows(sessions: SidebarSession[], options: { collapsed: boolean; limit: number; keepVisible?: ReadonlySet<string> }): SidebarSession[] {
  let ordinary = 0;
  // Viewed (or just-left) conversations survive the fold and the page limit like attention
  // rows, but still occupy their ordinary page slot so other rows never shift around them.
  return sessions.filter(session => {
    if (isSessionOngoingOrUnread(session)) return true;
    const kept = Boolean(options.keepVisible?.has(session.path));
    if (options.collapsed) return kept;
    return ordinary++ < options.limit || kept;
  });
}

export function buildSidebarGroups(sessions: SidebarSession[], groups: UiSessionGroup[]): {
  pinned: SidebarSession[];
  groups: { id: string; name: string; sessions: SidebarSession[] }[];
  ungrouped: SidebarSession[];
} {
  const groupById = new Map<string, { id: string; name: string; sessions: SidebarSession[] }>();
  const groupBySessionPath = new Map<string, string>();
  for (const group of groups) {
    if (groupById.has(group.id)) continue;
    groupById.set(group.id, { id: group.id, name: group.name, sessions: [] });
    for (const path of group.sessionPaths) {
      if (!groupBySessionPath.has(path)) groupBySessionPath.set(path, group.id);
    }
  }
  const pinned: SidebarSession[] = [];
  const ungrouped: SidebarSession[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    if (seen.has(session.path)) continue;
    seen.add(session.path);
    if (session.pinned) {
      pinned.push(session);
      continue;
    }
    const groupId = groupBySessionPath.get(session.path);
    const group = groupId === undefined ? undefined : groupById.get(groupId);
    (group ? group.sessions : ungrouped).push(session);
  }
  for (const bucket of groupById.values()) bucket.sessions = orderSessions(bucket.sessions);
  return { pinned, groups: [...groupById.values()], ungrouped: orderSessions(ungrouped) };
}

/** Keep conversations outside the project registry in their own section below projects. */
export function buildSidebarProjectGroups(sessions: SidebarSession[], projectPaths: readonly string[]): {
  projects: { workspace: string; sessions: SidebarSession[] }[];
  unassigned: SidebarSession[];
} {
  const projects = sidebarProjectPaths(projectPaths, null).map((workspace) => ({ workspace, sessions: [] as SidebarSession[] }));
  const projectByWorkspace = new Map(projects.map((project) => [sidebarWorkspaceKey(project.workspace), project]));
  const unassigned: SidebarSession[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    if (seen.has(session.path)) continue;
    seen.add(session.path);
    const project = projectByWorkspace.get(sidebarWorkspaceKey(session.workspace));
    (project ? project.sessions : unassigned).push(session);
  }
  for (const project of projects) project.sessions = pinnedFirst(project.sessions);
  return { projects, unassigned: pinnedFirst(unassigned) };
}

/** Pinned conversations lead their own list; each part keeps its usual order. */
function pinnedFirst(sessions: SidebarSession[]): SidebarSession[] {
  return [...orderSessions(sessions.filter((session) => session.pinned)), ...orderSessions(sessions.filter((session) => !session.pinned))];
}

/**
 * Manual sidebar positions: sessions without an explicit order keep their
 * time-based sort and stay above the manually arranged block below.
 */
export function orderSessions(sessions: SidebarSession[]): SidebarSession[] {
  if (!sessions.some((session) => Number.isFinite(session.order))) return sessions;
  const unordered = sessions.filter((session) => !Number.isFinite(session.order));
  const ordered = sessions
    .filter((session) => Number.isFinite(session.order))
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0)
      || Date.parse(right.modified) - Date.parse(left.modified));
  return [...unordered, ...ordered];
}

export function groupSessionsByDate(sessions: SidebarSession[], now = new Date()): {
  id: 'today' | 'yesterday' | 'week' | 'older';
  sessions: SidebarSession[];
}[] {
  // Construct calendar boundaries instead of subtracting 24-hour durations across DST.
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  const week = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
  const groups: ReturnType<typeof groupSessionsByDate> = [
    { id: 'today', sessions: [] },
    { id: 'yesterday', sessions: [] },
    { id: 'week', sessions: [] },
    { id: 'older', sessions: [] },
  ];
  for (const session of sessions) {
    const time = Date.parse(session.modified);
    const index = time >= today ? 0 : time >= yesterday ? 1 : time >= week ? 2 : 3;
    groups[index]!.sessions.push(session);
  }
  return groups.filter((group) => group.sessions.length > 0);
}
