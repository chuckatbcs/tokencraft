import { useLayoutEffect, useRef } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigationType } from "react-router-dom";
import { Github, LayoutDashboard, LogOut, Menu as MenuIcon, Settings, X } from "lucide-react";
import { Button, Container, Logo, Menu, MenuItem, MenuSeparator, ThemeToggle, buttonClass } from "@/components/ui";
import { accountName, accountText, AccountIdentity, AccountMenuHeading } from "@/components/AccountIdentity";
import { useAuth } from "@/lib/auth";
import { cn } from "@/lib/cn";
import { gatewayEnabled, staticPreview } from "@/lib/gateway";
import { connectPath, entryPath } from "@/lib/onboarding";

const NAV = [
  { to: "/models", label: "Models" },
  ...(gatewayEnabled ? [{ to: "/playground", label: "Playground" }] : [{ to: "/rankings", label: "Rankings" }]),
  { to: "/compare", label: "Compare" },
  { to: "/docs", label: "Docs" },
];

export default function MarketingLayout() {
  const { user, signedOutManager, dismissSignOut } = useAuth();
  const t = accountText(user);
  const navigation = user ? [...NAV, { to: "/dashboard", label: "Dashboard" }] : NAV;
  const { pathname, hash } = useLocation();
  const navigationType = useNavigationType();
  const previousPath = useRef(pathname);

  useLayoutEffect(() => {
    const leftLanding = previousPath.current === "/" && pathname !== "/";
    previousPath.current = pathname;
    if (leftLanding && navigationType === "PUSH" && !hash) {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [hash, navigationType, pathname]);

  return (
    // --site-header is the sticky bar's height (48px and its border), for whatever sticks or scrolls to an anchor under it.
    <div className="min-h-screen bg-bg text-fg [--site-header:3.0625rem]">
      <header className="sticky top-0 z-40 border-b border-border bg-bg">
        <Container className="flex max-[375px]:w-full max-[375px]:px-2">
          <Logo className="h-12 shrink-0 border-r border-border pe-4 max-[375px]:pe-2 sm:pe-5" />
          {/* The page links sit in the bar from 768px; below that they move into the menu at its end, so the bar stays one row. */}
          <nav aria-label="Main navigation" className="hidden flex-1 items-stretch md:flex">
            {navigation.map((n) => (
              <NavLink
                key={n.to}
                to={n.to}
                className={({ isActive }) => cn(
                  "flex items-center border-r border-border px-3 font-mono text-xs font-medium uppercase tracking-wide",
                  user && "md:max-lg:px-1.5",
                  isActive ? "bg-brand-fill text-brand-fg" : "text-muted hover:bg-surface2 hover:text-fg",
                )}
              >
                {n.label}
              </NavLink>
            ))}
          </nav>
          <div className="ml-auto flex items-stretch">
            <ThemeToggle className="h-12 w-12 touch:h-12 max-[375px]:w-10 border-0 border-l bg-transparent hover:border-border hover:bg-surface2" />
            {!staticPreview && <div className="flex items-center border-l border-border px-1 lg:px-2"><HeaderAuth /></div>}
            <Menu
              className="w-[calc(100vw-1.5rem)] p-2 transition-[opacity,scale,translate] data-ending-style:-translate-y-2 data-starting-style:-translate-y-2"
              trigger={
                <Button type="button" variant="ghost" aria-label="Main navigation"
                  className="group relative grid h-12 w-12 place-items-center border-0 border-l border-border p-0 text-fg hover:not-disabled:bg-surface2 data-popup-open:bg-surface2 max-[375px]:w-10 md:hidden">
                  <MenuIcon className="h-5 w-5 transition duration-base group-data-popup-open:rotate-90 group-data-popup-open:scale-50 group-data-popup-open:opacity-0" aria-hidden />
                  <X className="absolute h-5 w-5 -rotate-90 scale-50 opacity-0 transition duration-base group-data-popup-open:rotate-0 group-data-popup-open:scale-100 group-data-popup-open:opacity-100" aria-hidden />
                </Button>
              }
            >
              {navigation.map((n, index) => (
                <MenuItem
                  key={n.to}
                  render={<NavLink to={n.to} />}
                  className="min-h-12 px-3 font-mono text-sm font-medium uppercase tracking-wide aria-[current=page]:text-brand data-highlighted:aria-[current=page]:text-bg motion-safe:animate-fade-up"
                  style={{ animationDelay: `${index * 40}ms` }}
                >
                  {n.label}
                </MenuItem>
              ))}
            </Menu>
          </div>
        </Container>
      </header>

      {staticPreview && (
        <p className="border-b border-border bg-surface px-4 py-2 text-sm text-muted">
          <strong className="text-fg">Cloudflare preview.</strong> Browse the model catalog and docs. Sign-in and API requests will be available when the gateway is connected.
        </p>
      )}
      <main>
        {!user && signedOutManager && <div role="status" className="mx-auto flex max-w-xl items-start gap-3 border border-border bg-raised p-4 text-sm">
          <div className="flex flex-col gap-1">
            <strong>{t("Signed out of TokenCraft.")}</strong>
            {t("You may still be signed in to other Craft apps.")}
            <a className="text-brand underline" href={signedOutManager + "#sessions"} referrerPolicy="no-referrer">{t("Manage Craft ID sessions")}</a>
          </div>
          <Button variant="ghost" aria-label={t("Dismiss")} onClick={dismissSignOut}><X aria-hidden /></Button>
        </div>}
        <Outlet />
      </main>

      <footer className="border-t border-border bg-bg">
        <Container className="flex flex-wrap items-center justify-between gap-5 py-7">
          <Logo />
          <nav aria-label="Footer navigation" className="flex flex-wrap gap-x-5 gap-y-2 font-mono text-xs font-medium uppercase text-muted">
            <Link className="hover:text-fg" to="/models">Model catalog</Link>
            <Link className="hover:text-fg" to="/docs">API docs</Link>
            <a className="flex items-center gap-1.5 hover:text-fg" href="https://github.com/storytold/tokencraft"><Github className="h-4 w-4" aria-hidden /> GitHub</a>
          </nav>
        </Container>
      </footer>
    </div>
  );
}

/**
 * The header's auth corner. Guests get Sign in; a signed-in user gets their
 * avatar with a context menu (info, Dashboard, User Settings, Sign out). Renders nothing
 * during the initial /me probe so "Sign in" never flashes for someone who has a session.
 */
function HeaderAuth() {
  const { user, loading, signOutStatus } = useAuth();
  if (loading || signOutStatus) return <div className="w-15 sm:w-21" aria-hidden />;
  if (!user) {
    return (
      <Link to={entryPath("/login", connectPath)} className={buttonClass({}, "max-sm:px-2 max-sm:text-[10px] max-sm:tracking-[.02em]")}>Sign in</Link>
    );
  }
  return <UserMenu />;
}

function UserMenu() {
  const { user, logout } = useAuth();
  if (!user) return null;

  return (
    <div>
      <Menu
        className="w-64"
        trigger={
          <Button type="button" variant="ghost" aria-label={"Account menu for " + accountName(user)}
            className="min-h-11 min-w-11 px-1 data-popup-open:bg-surface2">
            <AccountIdentity user={user} />
          </Button>
        }
      >
        <AccountMenuHeading user={user} />
        <MenuSeparator />
        <MenuItem render={<Link to="/dashboard" />}>
          <LayoutDashboard className="h-4 w-4" aria-hidden />
          Dashboard
        </MenuItem>
        <MenuItem render={<Link to="/dashboard/user/settings" />}>
          <Settings className="h-4 w-4" aria-hidden />
          User Settings
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => void logout("/")}>
          <LogOut className="h-4 w-4" aria-hidden />
          {accountText(user)("Sign out of TokenCraft")}
        </MenuItem>
      </Menu>
    </div>
  );
}
