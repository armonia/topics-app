p = 'film/workflow.yml'
s = open(p).read()
def rep(a, b):
    global s
    assert s.count(a) >= 1, a[:60]
    s = s.replace(a, b, 1)
rep("      - name: Pages\n        if: inputs.built_by == ''\n", "      - name: Pages\n")
rep("          tar -czf built/public.tgz public\n", "")
rep("      - uses: actions/upload-artifact@v4\n        if: inputs.built_by == ''\n", "      - name: The pages of this commit\n        run: tar -czf built/public.tgz public\n      - uses: actions/upload-artifact@v4\n        if: inputs.built_by == ''\n")
open(p, 'w').write(s)
print('ok')
