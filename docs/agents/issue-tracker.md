# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI. `gh issue view`,
`gh pr view` and `gh pr edit` fail here with a "Projects (classic)" GraphQL error, so read
and change issues through the REST API.

## Conventions

- **Create**: `gh issue create --title "..." --body-file <file>`
- **Read**: `gh api repos/{owner}/{repo}/issues/<n>` and `.../issues/<n>/comments`
- **List**: `gh api --paginate 'repos/{owner}/{repo}/issues?state=open' --jq '.[] | select(.pull_request | not)'`
- **Comment**: `gh api repos/{owner}/{repo}/issues/<n>/comments -F body=@<file>`
- **Add label**: `gh api repos/{owner}/{repo}/issues/<n>/labels -f 'labels[]=<label>'`
- **Remove label**: `gh api -X DELETE repos/{owner}/{repo}/issues/<n>/labels/<label>`
- **Close**: comment first, then `gh api -X PATCH repos/{owner}/{repo}/issues/<n> -f state=closed`
- **Sub-issue**: `gh api -X POST repos/{owner}/{repo}/issues/<parent>/sub_issues -F sub_issue_id=<child database id>`
- **Blocked by**: `gh api -X POST repos/{owner}/{repo}/issues/<child>/dependencies/blocked_by -F issue_id=<blocker database id>`
- **Database id**: `gh api repos/{owner}/{repo}/issues/<n> --jq .id`

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` to have `/triage` treat external PRs as requests.)_

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read** above.

## Wayfinding operations

Used by `/wayfinder`. The map is one issue labeled `wayfinder:map`; its tickets are
sub-issues labeled `wayfinder:<type>` (`research`, `prototype`, `grilling`, `task`).

- **Frontier**: open sub-issues with no assignee and no open blocker, in map order.
- **Claim**: `gh api -X POST repos/{owner}/{repo}/issues/<n>/assignees -f 'assignees[]=<login>'`
- **Resolve**: comment the answer, close the ticket, add a link to the map's Decisions-so-far.
