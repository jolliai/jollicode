# DW6 Windows editor quoting

Both clients resolve the leading editor program before launching it. They preserve quoted arguments and the
`start` and `call` shell built-ins. Both quote the temporary file separately so spaces, `&` and `^` in its path
reach the editor intact. The original DW6 quoting difference is resolved.

The native client accepts an absolute `ComSpec` and otherwise uses the system copy of `cmd.exe`. It reports a
missing editor during lookup. The TypeScript client leaves that error to the shell using the resolved fallback
path. On Unix both run the editor directly.
