# Repository rulesets

The GitHub rulesets for `microsoft/v8-jsi`, kept as code. Each JSON file is the exact request
body for GitHub's [repository rulesets REST API](https://docs.github.com/rest/repos/rules), so
changes are reviewed in a pull request. A repository admin then applies them with the commands
below.

| File | Ruleset | What it does |
| --- | --- | --- |
| [branch-namespace-ruleset.json](./branch-namespace-ruleset.json) | Require namespaced branches | New branches must use an approved prefix |
| [release-branch-ruleset.json](./release-branch-ruleset.json) | Restrict release branch creation | Only repository admins create release branches |

Both rulesets use only the `creation` rule ("Restrict creations"). They refuse new branch names;
existing branches and pushes to them aren't affected. The pull request and status check rules
for `main` and the release branches come from other rulesets and still apply.

## Require namespaced branches

The ruleset covers all branches (`~ALL`) except the approved prefixes below. It has no bypass
actors, so it applies to everyone, admins included; an admin can still edit or delete it.

| Prefix | Used by |
| --- | --- |
| `user/<alias>/...` | People: topic, pull request, and test branches |
| `users/merlinbot/...` | 1ES auto-baselining pull requests |
| `dependabot/...` | Dependabot |
| `copilot/...` | Copilot coding agent |
| `*-stable` | Release branches, restricted by the next ruleset |
| `revert-*` | GitHub's Revert button |

Branches in forks aren't affected. The GitHub web editor proposes `<login>-patch-N` names, which
this ruleset refuses; use a `user/<alias>/` name instead. When a tool needs another prefix, add
it to `exclude` and to the table above in a pull request.

## Restrict release branch creation

Release branches end in `-stable`, for example `0.74-stable`. Only the repository admin role can
create one: the bypass actor `RepositoryRole` with ID 5 is GitHub's base admin role.

## Pattern syntax

GitHub matches each pattern against the full ref name with Ruby's
[`File.fnmatch`](https://docs.ruby-lang.org/en/master/File.html#method-c-fnmatch) and the
`File::FNM_PATHNAME` flag (see
[Using fnmatch syntax](https://docs.github.com/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository#using-fnmatch-syntax)):

- Keep the `refs/heads/` prefix in every pattern. `~ALL` means all branches.
- `*` never matches `/`: `*-stable` matches `0.74-stable` but not `user/alias/0.74-stable`.
- Use `foo/**/*` for a whole namespace: it matches `foo/a` and `foo/a/b/c`. A bare `foo/**`
  matches only one level.
- The Revert button keeps the slashes of the reverted branch, as in
  `revert-12-user/alias/fix`, so reverts need both `revert-*` and `revert-*/**/*`.

To see which rules apply to a branch name, before or after a change (the branch doesn't need to
exist):

```powershell
gh api repos/microsoft/v8-jsi/rules/branches/<branch> --jq '.[] | "\(.type) \(.ruleset_id)"'
```

## Apply

Creating, updating, and deleting rulesets needs the repository admin role. Run the commands from
this folder with the GitHub CLI.

Create the rulesets the first time; each command prints the new ruleset's ID:

```powershell
gh api --method POST repos/microsoft/v8-jsi/rulesets --input branch-namespace-ruleset.json --jq .id
gh api --method POST repos/microsoft/v8-jsi/rulesets --input release-branch-ruleset.json --jq .id
```

Update a ruleset after its file changes:

```powershell
gh api repos/microsoft/v8-jsi/rulesets --jq '.[] | "\(.id) \(.name)"'
gh api --method PUT repos/microsoft/v8-jsi/rulesets/<id> --input <file>
```

## Verify

Compare each live ruleset with its file. Only admins see `bypass_actors`.

```powershell
gh api repos/microsoft/v8-jsi/rulesets/<id> --jq '{name, target, enforcement, bypass_actors, conditions, rules}'
```

Then check sample names with the `rules/branches` command above: `foo` and `9.99-stable` list
`creation`, and `user/<alias>/foo` doesn't.

## Roll back

Set `"enforcement": "disabled"` in the file and update the ruleset, or delete it:

```powershell
gh api --method DELETE repos/microsoft/v8-jsi/rulesets/<id>
```
