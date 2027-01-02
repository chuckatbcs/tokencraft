import { useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import {
  BarChart3, BookOpen, Boxes, Building2, CreditCard, Folder, House, KeyRound, LayoutDashboard, ListTree,
  LogOut, Mail, Menu as MenuIcon, PanelLeftClose, PanelLeftOpen, Plug, Settings, Shield, Sparkles, Workflow,
} from "lucide-react";
import { ApiStatusBanner } from "@/components/ApiStatusBanner";
import { Button, Logo, Menu, MenuItem, MenuSeparator, ThemeToggle, Select, iconButton, skeleton } from "@/components/ui";
import { accountName, accountText, AccountIdentity, AccountMenuHeading } from "@/components/AccountIdentity";
import { accountDisplayName } from "@/lib/api";
import { CommerceProvider, useCommerce } from "@/lib/commerce";
import { FeatureProvider, useFeatures } from "@/lib/features";
import { useAuth } from "@/lib/auth";
import { OrgProvider, useOrg } from "@/lib/org";
import { cn } from "@/lib/cn";
import { gatewayEnabled, withProject } from "@/lib/gateway";
import { ProjectPicker, ProjectProvider, useProject } from "@/surfaces/projects/ProjectScope";

const projectPages = new Set(["/usage", "/requests", "/projects", "/workflows", "/billing", "/playground", "/routing"]);
const navHeading = "hud px-2.5 pb-1 text-faint";
const navItem = "flex min-h-9 items-center gap-2.5 border-l-2 border-transparent px-2 py-1.5 text-sm font-medium text-muted transition-colors hover:bg-hover hover:text-fg aria-[current=page]:border-brand aria-[current=page]:bg-brand/10 aria-[current=page]:font-semibold aria-[current=page]:text-brand touch:min-h-control-touch";
const navigationPreference = "tokencraft:workspace-navigation-collapsed";
type WorkspaceGroup = { label: string; links: { to: string; label: string; icon: typeof Folder; end?: boolean }[] };

function OrgSwitcher() {
  const { accounts, current, select } = useOrg();
  if (!accounts.length) return null;
  if (current && accounts.length === 1) {
    const name = accountDisplayName(current);
    return (
      <span title={name} className="flex min-w-0 items-center gap-2 text-sm font-semibold">
        <Building2 className="size-4 shrink-0 text-muted" aria-hidden />
        <span className="truncate">{name}</span>
      </span>
    );
  }
  return (
    <Select
      aria-label="Organization"
      value={current?.account_id ?? ""}
      onValueChange={select}
      className="min-h-9 bg-surface font-semibold"
    >
      {!current && <option value="" disabled>Choose an organization</option>}
      {accounts.map((account) => (
        <option key={account.account_id} value={account.account_id}>
          {accountDisplayName(account)}
        </option>
      ))}
    </Select>
  );
}

export default function DashboardLayout({ accountInQuery = false }: { accountInQuery?: boolean }) {
  return (
    <FeatureProvider>
      <CommerceProvider>
        <OrgProvider explicitScope={gatewayEnabled} accountInQuery={accountInQuery}>
          <DashboardProjectScope accountInQuery={accountInQuery} />
        </OrgProvider>
      </CommerceProvider>
    </FeatureProvider>
  );
}

function DashboardProjectScope({ accountInQuery }: { accountInQuery: boolean }) {
  const { current } = useOrg();
  return (
    <ProjectProvider accountId={gatewayEnabled ? current?.account_id : undefined} includeAccountInUrl={accountInQuery}>
      <DashboardShell accountInQuery={accountInQuery} />
    </ProjectProvider>
  );
}

function DashboardShell({ accountInQuery }: { accountInQuery: boolean }) {
  const { user } = useAuth();
  const { current, error, loading, reload } = useOrg();
  const { projects, loading: projectsLoading } = useProject();
  const { pathname } = useLocation();
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(navigationPreference) === "true"; }
    catch { return false; }
  });
  const relativePath = pathname.replace(/^\/dashboard(?:\/acct_[A-Za-z0-9]+)?(?=\/|$)/i, "").toLowerCase();
  const page = "/" + relativePath.split("/")[1];
  const showProjectPicker = gatewayEnabled && (projectPages.has(page) || /^\/providers\/data-handling\/?$/.test(relativePath))
    && !/^\/requests\/generation\/?$/.test(relativePath) && (projects.length > 0 || projectsLoading);
  const showWorkspaceStatus = !accountInQuery && page !== "/user" && !current && (loading || Boolean(error));
  const showWorkspaceError = error && page !== "/user" && (showWorkspaceStatus || current);

  if (!user) return null;

  function toggleNavigation() {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem(navigationPreference, String(next)); }
    catch { /* Keep the current layout if preferences cannot be saved. */ }
  }

  return (
    <div className="min-h-dvh bg-bg text-fg [--workspace-top:0px] sm:[--workspace-top:3rem]">
      <a href="#workspace-content" className="sr-only z-70 bg-surface px-3 py-2 text-brand focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
        onClick={(event) => {
          const content = document.getElementById("workspace-content");
          if (!content) return;
          event.preventDefault();
          content.focus({ preventScroll: true });
          content.scrollIntoView({ block: "start" });
        }}>Skip to content</a>
      <div className="flex">
        <aside className={cn("sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-border bg-surface lg:flex", collapsed ? "w-14" : "w-48")}>
          <div className={cn("flex h-12 shrink-0 items-center border-b border-border", collapsed ? "justify-center" : "px-3")}>
            <Logo withText={!collapsed} />
          </div>
          <nav id="workspace-navigation" aria-label="Workspace navigation" className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
            <WorkspaceLinks collapsed={collapsed} />
          </nav>
          <div aria-hidden className="pointer-events-none h-28 shrink opacity-55 [background:var(--craft-field)] [mask-image:linear-gradient(transparent,black)] forced-colors:hidden" />
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <ApiStatusBanner />
          <header className="z-30 flex min-h-12 flex-wrap items-center gap-x-2 border-b border-border bg-surface px-gutter sm:sticky sm:top-0 sm:flex-nowrap sm:gap-x-3">
            <div className="lg:hidden">
              <Menu align="start" className="max-h-[var(--available-height)] w-64 overflow-y-auto"
                trigger={<Button type="button" variant="ghost" aria-label="Workspace navigation" className={cn(iconButton, "border-transparent")}><MenuIcon className="size-4" aria-hidden /></Button>}>
                <WorkspaceLinks mobile />
              </Menu>
            </div>
            <Button type="button" variant="ghost" className={cn(iconButton, "hidden border-transparent lg:inline-grid")}
              aria-label={collapsed ? "Expand workspace navigation" : "Collapse workspace navigation"}
              title={collapsed ? "Expand workspace navigation" : "Collapse workspace navigation"}
              aria-expanded={!collapsed} aria-controls="workspace-navigation" onClick={toggleNavigation}>
              {collapsed ? <PanelLeftOpen className="size-4" aria-hidden /> : <PanelLeftClose className="size-4" aria-hidden />}
            </Button>
            <div className="min-w-0 flex-1 sm:max-w-64"><OrgSwitcher /></div>
            {showProjectPicker && (
              <div className="order-last flex min-w-0 basis-full items-center gap-2 border-t border-border py-2 sm:order-none sm:max-w-72 sm:basis-auto sm:border-t-0 sm:border-l sm:py-0 sm:pl-3">
                <span className="shrink-0 text-xs font-medium text-muted" aria-hidden>Project</span>
                <div className="min-w-0 flex-1"><ProjectPicker compact /></div>
              </div>
            )}
            <div className="ml-auto flex min-h-12 shrink-0 items-center gap-1">
              <span aria-hidden className="mr-2 hidden h-3 w-8 [background:var(--craft-rule)] xl:block forced-colors:hidden" />
              <ThemeToggle className="border-transparent" />
              <WorkspaceAccountMenu />
            </div>
          </header>
          <main id="workspace-content" tabIndex={-1} className="min-w-0 flex-1 scroll-mt-(--workspace-top) px-gutter pt-4 pb-8 sm:pt-5">
            {showWorkspaceError && <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 border border-rose-500/30 bg-rose-500/10 p-3 text-sm">
              <p role="alert">{error}</p>
              <Button type="button" variant="ghost" size="sm" onClick={() => void reload()}>Reload organizations</Button>
            </div>}
            {showWorkspaceStatus
              ? loading && <div role="status" className="mx-auto max-w-7xl space-y-4">
                <span className="sr-only">Loading your workspace…</span>
                <div className={cn(skeleton, "h-8 w-36")} aria-hidden />
                <div className={cn(skeleton, "h-36 w-full")} aria-hidden />
              </div>
              : <Outlet />}
          </main>
        </div>
      </div>
    </div>
  );
}

function WorkspaceLinks({ mobile = false, collapsed = false }: { mobile?: boolean; collapsed?: boolean }) {
  const { current, withScope } = useOrg();
  const { project } = useProject();
  const { pathname, search, hash } = useLocation();
  const commerce = useCommerce();
  const features = useFeatures();
  const scoped = (path: string) => withProject(withScope(path), project?.id);
  const playground = pathname === "/playground" ? pathname + search + hash : withProject("/playground", project?.id, current?.account_id);
  const groups: WorkspaceGroup[] = [
    ...(gatewayEnabled ? [{
      label: "Build",
      links: [
        { to: playground, label: "Playground", icon: Sparkles },
        ...(features?.workflows ? [{ to: scoped("/workflows"), label: "Workflows", icon: Workflow }] : []),
      ],
    }] : []),
    {
      label: "Monitor",
      links: [
        ...(!gatewayEnabled ? [{ to: withScope(""), label: "Overview", icon: LayoutDashboard, end: true }] : []),
        { to: scoped("/requests"), label: "Requests", icon: ListTree },
        ...(gatewayEnabled ? [{ to: scoped("/usage"), label: "Usage", icon: BarChart3 }] : []),
      ],
    },
    {
      label: "Manage",
      links: [
        ...(gatewayEnabled ? [
          { to: scoped("/projects"), label: "Projects", icon: Folder },
          { to: scoped("/providers"), label: "Providers", icon: Plug },
        ] : []),
        { to: scoped("/keys"), label: "API keys", icon: KeyRound },
        { to: scoped("/organization"), label: "Organization", icon: Building2 },
        ...((commerce?.managed_credits || commerce?.craft_wallet) ? [{ to: scoped("/billing"), label: "Billing", icon: CreditCard }] : []),
      ],
    },
    {
      label: "Reference",
      links: [
        ...(mobile ? [{ to: "/", label: "TokenCraft home", icon: House }] : []),
        { to: "/models", label: "Model catalog", icon: Boxes },
        { to: "/docs", label: "API docs", icon: BookOpen },
      ],
    },
  ];

  return groups.map(({ label, links }, index) => (
    <div key={label} role="group" aria-label={label} className={cn(index > 0 && (mobile || collapsed ? "mt-1 border-t border-border pt-1" : "mt-3"))}>
      {!collapsed && <p className={navHeading} aria-hidden>{label}</p>}
      {links.map(({ to, icon: Icon, end, label: name }) => {
        const content = <><Icon className="size-4 shrink-0" aria-hidden /><span className={cn(collapsed && "sr-only")}>{name}</span></>;
        return mobile
          ? <MenuItem key={name} className="min-h-9 font-medium aria-[current=page]:text-brand data-highlighted:aria-[current=page]:text-bg touch:min-h-control-touch" render={<NavLink to={to} end={end} />}>{content}</MenuItem>
          : <NavLink key={name} to={to} end={end} title={collapsed ? name : undefined}
            className={cn(navItem, collapsed && "justify-center pr-0 pl-0")}>{content}</NavLink>;
      })}
    </div>
  ));
}

function WorkspaceAccountMenu() {
  const { user, logout } = useAuth();
  if (!user) return null;

  return (
    <Menu className="w-64" trigger={
      <Button type="button" variant="ghost" aria-label={"Account menu for " + accountName(user)} className="relative min-h-11 min-w-11 shrink-0 px-1 md:pe-2.5"
        title={user.email_verified ? "Account menu" : "Account menu · Verify email"}>
        <AccountIdentity user={user} />
        {!user.email_verified && <span className="absolute right-0.5 top-0.5 size-2 rounded-full bg-amber-500 ring-2 ring-bg" aria-hidden />}
      </Button>
    }>
      <AccountMenuHeading user={user} />
      <MenuSeparator />
      {!user.email_verified && <MenuItem render={<Link to="/dashboard/user/settings#email-verification" />} className="text-amber-700 dark:text-amber-300 data-highlighted:text-bg">
        <Mail className="size-4" aria-hidden /> Verify email
      </MenuItem>}
      <MenuItem render={<Link to="/dashboard/user/settings" />}>
        <Settings className="size-4" aria-hidden /> User settings
      </MenuItem>
      {user.is_staff && <MenuItem render={<Link to="/admin" />}>
        <Shield className="size-4" aria-hidden /> Operator admin
      </MenuItem>}
      <MenuSeparator />
      <MenuItem onClick={() => void logout("/")}>
        <LogOut className="size-4" aria-hidden /> {accountText(user)("Sign out of TokenCraft")}
      </MenuItem>
    </Menu>
  );
}
