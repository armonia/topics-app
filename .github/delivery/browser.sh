# browser.sh <chromium|webkit|shots> <n/m | engine>
set -o pipefail
cat > playwright.delivery.config.ts <<'C'
import base from "./playwright.config";
const webkit = base.projects!.find((p) => p.name === "webkit")!;
export default { ...base, projects: [{ ...webkit, testMatch: ["**/{settings-*,user-menu-*,profile-menu,identity-chips,user-bar,sidebar-status-in-menu,select-width,device-access,zz-delivery}.spec.ts"], testIgnore: [] }] };
C
touched=$(git diff --name-only --diff-filter=d origin/main HEAD -- 'tests/e2e/*.spec.ts' | grep -v zz-delivery)
case $1 in
  chromium) A="--project=chromium --shard=$2 $(echo $touched tests/e2e/select-width.spec.ts tests/e2e/user-menu-width.spec.ts tests/e2e/profile-menu.spec.ts)" ;;
  webkit) A="-c playwright.delivery.config.ts --grep-invert pictures --shard=$2 /device-access /settings-devices" ;;
  shots) [ $2 = webkit ] && A="-c playwright.delivery.config.ts tests/e2e/zz-delivery.spec.ts" || A="--project=chromium tests/e2e/zz-delivery.spec.ts" ;;
esac
npx playwright test $A --workers=2 --reporter=list 2>&1 | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' | tee out.txt | grep -aE "^ +[0-9]+ (passed|failed|flaky|skipped|did not run)|^ +✘|^ +[0-9]+\) |^ +(Error|Expected|Received|Locator):" | cut -c1-240; r=${PIPESTATUS[0]}
echo "RESULT $1 $2 exit=$r ok=$(grep -cE '^ +✓' out.txt) red=$(grep -cE '^ +✘' out.txt) skipped=$(grep -cE '^ +- +[0-9]' out.txt)"
grep -E '^ +- +[0-9]' out.txt | cut -c1-160
exit $r
