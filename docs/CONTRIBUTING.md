# Contributing

This project welcomes contributions and suggestions.  Most contributions require you to agree to a
Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us
the rights to use your contribution. For details, visit https://cla.opensource.microsoft.com.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide
a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions
provided by the bot. You will only need to do this once across all repos using our CLA.

Branches pushed to this repository must use an approved prefix, such as `user/<alias>/` for
people's branches; branches in forks aren't affected. The prefixes are listed in the
[repository rulesets](../.ado/repo-rules/README.md).

## Change files

Install the tooling with `npm ci` in `scripts/`. From the repository root, stage your edits
and run `npm run change -- --no-commit` to generate and stage a Beachball change file. If your
fork's default branch is not your PR target, pass `--branch upstream/main` (or the matching
remote and branch). Commit the generated file with your changes. Use `none` for changes that
don't affect a shipped package, `patch` for fixes, and `minor` for features. The legacy package
doesn't allow `minor`. `major` isn't allowed; see the [Node.js major sync
procedure](versioning.md#releasing). Changes limited to paths ignored by
[`beachball.config.js`](../beachball.config.js), such as `docs/` and lockfiles, don't need a file.

Beachball assigns changes under `src/legacy/` to `reactnative.v8jsi.windows` and other code to
`microsoft.javascript.v8` (V8 and LibNode). For shared code that also affects the legacy
package, generate a second file with
`npm run change -- --no-commit --package reactnative.v8jsi.windows`.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).
For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or
contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.