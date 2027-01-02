import { ChevronDown, ExternalLink, MonitorSmartphone } from "lucide-react";
import { createI18n, resolveLanguage } from "@craft/i18n";
import type { ApiUser } from "@/lib/api";
import { MenuItem } from "@/components/ui";
import { UserAvatar } from "@/components/UserAvatar";

const catalogs = {
  "es": {
    "Manage Craft ID": "Gestionar Craft ID",
    "Devices & activity": "Dispositivos y actividad",
    "Sign out of TokenCraft": "Cerrar sesión en TokenCraft",
    "Signed out of TokenCraft.": "Has cerrado sesión en TokenCraft.",
    "You may still be signed in to other Craft apps.": "Es posible que sigas conectado en otras aplicaciones de Craft.",
    "Manage Craft ID sessions": "Gestionar sesiones de Craft ID",
    "Dismiss": "Cerrar",
    "Account Manager": "Administrador de cuentas" },
  "de": {
    "Manage Craft ID": "Craft ID verwalten",
    "Devices & activity": "Geräte und Aktivitäten",
    "Sign out of TokenCraft": "Von TokenCraft abmelden",
    "Signed out of TokenCraft.": "Von TokenCraft abgemeldet.",
    "You may still be signed in to other Craft apps.": "Du bist möglicherweise noch bei anderen Craft-Apps angemeldet.",
    "Manage Craft ID sessions": "Craft ID-Sitzungen verwalten",
    "Dismiss": "Schließen",
    "Account Manager": "Kontoverwaltung" },
  "fr": {
    "Manage Craft ID": "Gérer Craft ID",
    "Devices & activity": "Appareils et activité",
    "Sign out of TokenCraft": "Se déconnecter de TokenCraft",
    "Signed out of TokenCraft.": "Déconnexion de TokenCraft effectuée.",
    "You may still be signed in to other Craft apps.": "Votre session peut rester ouverte dans d’autres applications Craft.",
    "Manage Craft ID sessions": "Gérer les sessions Craft ID",
    "Dismiss": "Fermer",
    "Account Manager": "Gestion du compte" },
  "pt-BR": {
    "Manage Craft ID": "Gerenciar Craft ID",
    "Devices & activity": "Dispositivos e atividade",
    "Sign out of TokenCraft": "Sair de TokenCraft",
    "Signed out of TokenCraft.": "Você saiu de TokenCraft.",
    "You may still be signed in to other Craft apps.": "Você ainda pode estar conectado a outros aplicativos Craft.",
    "Manage Craft ID sessions": "Gerenciar sessões do Craft ID",
    "Dismiss": "Fechar",
    "Account Manager": "Gerenciador de contas" },
};

export function accountName(user: ApiUser) {
  return user.display_name?.trim() || user.craft_profile?.handle || "Craft ID";
}

export function AccountIdentity({ user }: { user: ApiUser }) {
  const name = accountName(user);
  return (
    <span className="inline-flex items-center gap-2 font-sans text-[14px] font-semibold tracking-normal text-fg normal-case">
      <UserAvatar user={user} className="size-8 text-xs md:size-6 touch:md:size-8" navigation />
      <span className="hidden max-w-26 truncate md:block">{name}</span>
      <ChevronDown size={14} aria-hidden className="hidden md:block" />
    </span>
  );
}

export function accountText(user?: ApiUser | null) {
  return createI18n(resolveLanguage(user?.preferred_locale, navigator.languages), catalogs).t;
}

export function AccountManager({ user, menu = false }: { user: ApiUser; menu?: boolean }) {
  if (!user.account_manager_url) return null;
  const { t } = createI18n(resolveLanguage(user.preferred_locale, navigator.languages), catalogs);
  const link = { href: user.account_manager_url, referrerPolicy: "no-referrer" } as const;
  return menu ? (
    <>
      <MenuItem render={<a {...link} />}>
        <ExternalLink className="size-4" aria-hidden /> {t("Manage Craft ID")}
      </MenuItem>
      <MenuItem render={<a {...link} href={link.href + "#sessions"} />}>
        <MonitorSmartphone className="size-4" aria-hidden /> {t("Devices & activity")}
      </MenuItem>
    </>
  ) : <a {...link} className="inline-block mt-2 text-sm font-medium text-brand hover:underline">{t("Account Manager")}</a>;
}

export function AccountMenuHeading({ user }: { user: ApiUser }) {
  return (
    <>
      <div className="px-2 py-2 wrap-anywhere">
        {(user.display_name || user.craft_profile || user.account_manager_url) && <p className="text-sm font-semibold">{accountName(user)}</p>}
        {user.craft_profile?.handle && <p className="text-xs text-muted">@{user.craft_profile.handle}</p>}
        {!user.account_manager_url && <p className="truncate text-xs text-muted">{user.email}</p>}
        {user.account_manager_url && !user.display_name?.trim() && !user.craft_profile?.handle &&
          <p className="truncate text-xs text-muted">{user.email.replace(/^(.).*@/, "$1…@")}</p>}
      </div>
      <AccountManager user={user} menu />
    </>
  );
}
