// What starting a session does, in one line, for the panel's Start tab and the team editor's start dialog: the lead
// starts now; members start later, only when the lead gives them work.
import { runtimeLabel, type Team } from "../shared/team";
import { t } from "./i18n";

/** "Starts the lead (claude/opus) now, in main. Members (2 roles, 3 candidates) start only when the work needs them." */
export function startSummary(team: Pick<Team, "lead" | "roles" | "candidates">, place: string): string {
  const members = [
    team.roles.length ? t("app.teams.roles", { count: team.roles.length }) : null,
    team.candidates.length ? t("app.teams.candidates", { count: team.candidates.length }) : null,
  ].filter((part): part is string => part !== null);
  const lead = runtimeLabel(team.lead);
  return members.length
    ? t("app.start.summaryWithMembers", { lead, place, members: members.join(t("app.start.summarySeparator")) })
    : t("app.start.summary", { lead, place });
}
