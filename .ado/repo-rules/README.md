# Repository rulesets

The GitHub rulesets for `microsoft/v8-jsi`, kept as code. Each JSON file is the exact request
body for GitHub's [repository rulesets REST API](https://docs.github.com/rest/repos/rules), so
changes are reviewed in a pull request. A repository admin then applies them with the commands
below.

| File | Ruleset | What it does |
| --- | --- | --- |
| [branch-namespace-ruleset.json](./branch-namespace-ruleset.json) | Require namespaced branches | New branches must use an approved prefix |
| [release-branch-ruleset.json](./release-branch-ruleset.json) | Restrict release branch creation | Only repository admins create release branches |
| [retired-branch-ruleset.json](./retired-branch-ruleset.json) | Block retired branch names | No new `*-stable` or `1es-pt*` branches |
| [pr-validation-ruleset.json](./pr-validation-ruleset.json) | PR validation | Pull request, review, and status check rules for `main` and release branches |

The first three rulesets use only the `creation` rule ("Restrict creations"). They refuse new
branch names; existing branches and pushes to them aren't affected.

Release branches go under `releases/`, for example `releases/1.2`. Earlier release branches end
in `-stable`, for example `0.74-stable`; they keep their protection, and no new ones can be
created.

## Require namespaced branches

The ruleset covers all branches (`~ALL`) except the approved prefixes below. It has no bypass
actors, so it applies to everyone, admins included; an admin can still edit or delete it.

| Prefix | Used by |
| --- | --- |
| `user/<alias>/...` | People: topic, pull request, and test branches |
| `users/merlinbot/...` | 1ES auto-baselining pull requests |
| `dependabot/...` | Dependabot |
| `copilot/...` | Copilot coding agent |
| `releases/...` | Release branches, restricted by the next ruleset |
| `revert-*` | GitHub's Revert button |

Branches in forks aren't affected. The GitHub web editor proposes `<login>-patch-N` names, which
this ruleset refuses; use a `user/<alias>/` name instead. When a tool needs another prefix, add
it to `exclude` and to the table above in a pull request.

## Restrict release branch creation

Only the repository admin role can create a branch under `releases/`: the bypass actor
`RepositoryRole` with ID 5 is GitHub's base admin role.

## Block retired branch names

Nobody can create a new branch whose name matches `*-stable`, such as `9.99-stable`, or whose
name has a part that starts with `1es-pt`, such as `user/<alias>/1es-pt-foo`. The one exception
is the 1ES auto-baselining branch `users/merlinbot/1es-pt-auto-baselining-pr`. Existing branches
with such names aren't affected.

## PR validation

Covers `main`, `releases/...`, and the earlier `*-stable` branches:

- no deletion and no force push;
- changes arrive through a pull request with one approval, code-owner review, and approval of
  the last push, and merge only by squash, which keeps history linear;
- the `microsoft.v8-jsi.pr` check must pass, and Copilot reviews each push to a pull request.
  The check comes from the PR validation pipeline, `.ado/windows-pr.yml`, which runs for pull
  requests into `main` and `releases/...`.

The status check isn't required when a branch is created, so an admin can create a release
branch from a commit on `main`. The organization's ruleset adds its own rules for `main`.

## Pattern syntax

GitHub matches each pattern against the full ref name with Ruby's
[`File.fnmatch`](https://docs.ruby-lang.org/en/master/File.html#method-c-fnmatch) and the
`File::FNM_PATHNAME` flag (see
[Using fnmatch syntax](https://docs.github.com/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository#using-fnmatch-syntax)):

- Keep the `refs/heads/` prefix in every pattern. `~ALL` means all branches.
- `*` never matches `/`: `*-stable` matches `0.74-stable` but not `user/alias/0.74-stable`.
- Use `foo/**/*` for a whole namespace: it matches `foo/a` and `foo/a/b/c`. A bare `foo/**`
  matches only one level. `user/*/**/*` also requires the alias segment: it matches
  `user/alias/fix` but not `user/fix`.
- `[eE]` matches one character from the set. A complemented set (`[^...]`) isn't supported.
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

Create a ruleset that doesn't exist yet; the command prints its ID:

```powershell
gh api --method POST repos/microsoft/v8-jsi/rulesets --input <file> --jq .id
```

Update an existing ruleset after its file changes:

```powershell
gh api repos/microsoft/v8-jsi/rulesets --jq '.[] | "\(.id) \(.name)"'
gh api --method PUT repos/microsoft/v8-jsi/rulesets/<id> --input <file>
```

## Verify

Compare each live ruleset with its file. Only admins see `bypass_actors`.

```powershell
gh api repos/microsoft/v8-jsi/rulesets/<id> --jq '{name, target, enforcement, bypass_actors, conditions, rules}'
```

Then check sample names with the `rules/branches` command above: `foo`, `9.99-stable`,
`releases/1.2`, and `user/<alias>/1es-pt-foo` list `creation`, `releases/1.2` also lists the
PR validation rules, and `user/<alias>/foo` lists none.

## Roll back

Update the ruleset with the previous version of its file from Git history. To turn off the
namespace ruleset, set `"enforcement": "disabled"` in its file and update it, or delete it:

```powershell
gh api --method DELETE repos/microsoft/v8-jsi/rulesets/<id>
```

The other three rulesets work together, so change them only by updating their files. Don't
delete the PR validation ruleset: `main` depends on it.
