# Explicit project paths

`resolveTarget(projectRoot, target)` must keep path resolution inside the
selected project. POSIX and Windows roots are both valid inputs. Absolute
targets that stay inside `projectRoot` (such as `/projects/a/src/main.js` for
`/projects/a`) must be normalized and accepted; relative or absolute targets
outside `projectRoot`, as well as non-string, empty, or drive-relative targets,
must throw.
