import {readFileSync,mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';

// Executes the real "Pick iOS runner" and "iOS toolchain gate" bodies from both workflows with
// stubbed git/xcodebuild/xcrun, so the Expo-major -> runner rule is tested as shipped.
const bash=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'bash';
assert.ok(process.platform!=='win32'||existsSync(bash));
const body=(workflow,name)=>{
  const step=workflow.split(`      - name: ${name}\n`)[1].split('\n      - name:')[0];
  const lines=step.split('        run: |\n')[1].split('\n');
  const end=lines.findIndex(line=>line.trim()&&!line.startsWith('          '));
  return (end<0?lines:lines.slice(0,end)).map(line=>line.slice(10)).join('\n');
};
const envOf=(workflow)=>{
  const block=workflow.split('\nenv:\n')[1].split('\njobs:')[0];
  return {
    XCODE_27_MIN_EXPO_MAJOR:block.match(/XCODE_27_MIN_EXPO_MAJOR: "(\d+)"/)[1],
    EXPO_MAJOR_JS:block.split('EXPO_MAJOR_JS: >-\n')[1].split('\n').map(line=>line.trim()).filter(Boolean).join(' '),
  };
};
const dir=mkdtempSync(join(tmpdir(),'ios-runner-'));
let cases=0;
try {
  for(const file of ['run.yml','native-acceptance.yml']){
    const workflow=readFileSync(new URL(`../.github/workflows/${file}`,import.meta.url),'utf8');
    assert.match(workflow,/needs: runner/,`${file}: build job waits for the runner choice`);
    assert.match(workflow,/needs\.runner\.outputs\.label == 'xcode-27' && 'xcode-27' \|\| 'macos-26'/,`${file}: runs-on allows only the two supported iOS images`);
    const env=envOf(workflow);
    const pick=body(workflow,'Pick iOS runner');
    const gate=body(workflow,'iOS toolchain gate');
    const runPick=(platform,expo,target='app')=>{
      const cwd=join(dir,`${file}-${platform}-${expo}-${cases++}`);mkdirSync(cwd,{recursive:true});
      const pkg=join(cwd,'package.json');writeFileSync(pkg,JSON.stringify({dependencies:expo?{expo}:{}}));
      const out=join(cwd,'out');writeFileSync(out,'');
      const stub=`git() { if [ "$1" = -C ] && [ "$3" = show ]; then cat "${pkg.replace(/\\/g,'/')}"; else printf 'GIT:%s\\n' "$*"; fi; };\n`;
      const r=spawnSync(bash,['-c',stub+pick],{cwd,encoding:'utf8',env:{...process.env,...env,TARGET:target,PLATFORM:platform,SOURCE_COMMIT:'',TKN:'t',REPO:'o/r',RUNNER_TEMP:cwd.replace(/\\/g,'/'),GITHUB_OUTPUT:out.replace(/\\/g,'/')}});
      return {status:r.status,output:r.stdout+r.stderr,label:(readFileSync(out,'utf8').match(/label=(.*)/)||[])[1]};
    };
    for(const [expo,label] of [['~58.1.0','xcode-27'],['^59.0.0','xcode-27'],['~57.0.34','macos-26'],['56.0.1','macos-26']]){
      const r=runPick('ios',expo);assert.equal(r.status,0,r.output);assert.equal(r.label,label,`${file} ${expo}`);
    }
    const android=runPick('android','~58.1.0');assert.equal(android.status,0,android.output);assert.equal(android.label,'ubuntu-latest');assert.doesNotMatch(android.output,/GIT:/,'Android never clones');
    assert.notEqual(runPick('ios','').status,0,'missing expo fails closed');
    assert.notEqual(runPick('ios','~58.1.0','../x').status,0,'invalid target rejected');

    const runGate=(expo,xcode)=>{
      const cwd=join(dir,`${file}-gate-${expo}-${xcode}-${cases++}`);mkdirSync(join(cwd,'src/app'),{recursive:true});
      writeFileSync(join(cwd,'src/app/package.json'),JSON.stringify({dependencies:{expo}}));
      const stub=`xcodebuild() { printf 'Xcode ${xcode}\\nBuild version X\\n'; }; xcrun() { echo ${xcode}; };\n`;
      const r=spawnSync(bash,['-c',stub+gate],{cwd,encoding:'utf8',env:{...process.env,...env,TARGET:'app'}});
      return {status:r.status,output:r.stdout+r.stderr};
    };
    for(const [expo,xcode,ok] of [['~58.1.0','27.1',true],['~58.1.0','26.6',false],['~57.0.34','26.6',true],['~57.0.34','27.1',false]]){
      const r=runGate(expo,xcode);assert.equal(r.status===0,ok,`${file} gate ${expo} on Xcode ${xcode}: ${r.output}`);assert.match(r.output,/IOS_TOOLCHAIN/);
    }
  }
  console.log(`PASS — ${cases} runner/gate executions across run.yml and native-acceptance.yml`);
} finally {rmSync(dir,{recursive:true,force:true});}
