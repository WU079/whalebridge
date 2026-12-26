import fs from 'node:fs';
import path from 'node:path';
import {spawnSync,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {HubError} from './errors.mjs';

function guard(ok,msg) {
  if(!ok) throw new HubError(msg,409,'worktree');
}
function real(dir) {
  guard(dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory(),'工作目录不存在，请检查仓库路径或撤回后重新派活。');
  return fs.realpathSync.native(dir);
}

const runGit=promisify(execFile);
const cleanEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));

// Name-only background scans. Never run user-provided programs or inspect file contents here.
export async function changes(run) {
  const {base}=JSON.parse(run.isolation);
  const opts={cwd:run.worktree_path,env:{...cleanEnv(),GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'},
    windowsHide:true,timeout:8000,maxBuffer:2**20};
  const names=async (...args)=>(await runGit('git',['-c','core.fsmonitor=false',...args],opts))
    .stdout.split('\0').filter(Boolean);
  const tracked=await names('diff','--name-only','--no-ext-diff','--no-renames','-z',base,'--');
  const fresh=await names('ls-files','--others','--exclude-standard','-z');
  return [...new Set([...tracked,...fresh])].sort();
}

export function git(dir,...args) {
  const env=cleanEnv();
  const r=spawnSync('git',['-c','core.hooksPath='+path.join(dir,'.git','wb-no-hooks'),
    '-c','core.quotePath=false','-c','commit.gpgSign=false',...args],
    {cwd:dir,env:{...env,GIT_TERMINAL_PROMPT:'0'},encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:2**20});
  guard(r.status===0,'Git 操作未完成 · '+(r.error?.message||r.stderr||r.stdout||args[0]).trim().slice(-1000));
  return r.stdout.trim();
}
const head=dir=>git(dir,'rev-parse','--verify','HEAD');
const branch=dir=>git(dir,'symbolic-ref','--short','HEAD');
function identity(dir){
  const [top,common,admin,sha,ref]=git(dir,'rev-parse','--path-format=absolute','--show-toplevel',
    '--git-common-dir','--absolute-git-dir','HEAD','--symbolic-full-name','HEAD').split(/\r?\n/);
  return {top:real(top),common:real(common),admin,sha,ref};
}
function clean(dir,admin){
  guard(!git(dir,'status','--porcelain','--untracked-files=normal'),'工作区有未提交的改动，请先检查并提交要交付的文件。');
  for(const name of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply','rebase-merge']){
    guard(!fs.existsSync(path.join(admin,name)),'仓库正在合并或变基，请先完成现有 Git 操作。');
  }
}
function inside(parent,dir){
  const rel=path.relative(parent,dir);
  return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);
}

export function createTree(dataDir,repo,taskId,runId) {
  const root=repo?real(repo):null;
  const parent=root && inside(root,dataDir)?path.join(path.dirname(root),'.whalebridge-runs'):path.join(dataDir,'worktrees');
  const dir=path.join(parent,runId);
  guard(!fs.existsSync(dir),'工作目录已存在，请重试。');
  fs.mkdirSync(parent,{recursive:true});
  if(!root){
    fs.mkdirSync(dir);
    return {dir:real(dir),branch:null,meta:{mode:'folder'}};
  }
  guard(real(git(root,'rev-parse','--show-toplevel'))===root,'请指定 Git 仓库根目录。');
  guard(!inside(root,real(parent)),'工作树必须位于仓库之外。');
  const target=branch(root),base=head(root);
  const name='whalebridge/'+taskId.toLowerCase()+'-'+runId.toLowerCase()+'/work';
  git(root,'worktree','add','-b',name,dir,base);
  return {dir:real(dir),branch:name,meta:{mode:'git',root,target,base}};
}

// Never force removal. A failed dispatch must not discard any files.
export function releaseTree(tree) {
  if(tree.branch) git(tree.meta.root,'worktree','remove',tree.dir);
  else fs.rmdirSync(tree.dir);
}

export function verifyTree(run,requireClean=false) {
  const dir=run.worktree_path;
  guard(dir && real(dir)===dir,'运行工作区已变化，请检查路径。');
  if(!run.branch) return null;
  const meta=JSON.parse(run.isolation);
  const {top,common,admin,sha,ref}=identity(dir);
  guard(top===dir && ref==='refs/heads/'+run.branch,'工作树或运行分支已切换。');
  guard(common===real(git(meta.root,'rev-parse','--path-format=absolute','--git-common-dir')),'工作树与目标仓库不匹配。');
  if(requireClean) clean(dir,admin);
  guard(git(dir,'merge-base',meta.base,sha)===meta.base,'交付版本已偏离派活基线。');
  return sha;
}

export function preview(run) {
  guard(run?.branch && run.status==='completed' && run.submitted_sha && !run.merged_sha,'仅可合并已验收、尚未合并的 Git 运行。');
  const {root,target,base}=JSON.parse(run.isolation);
  guard(verifyTree(run,true)===run.submitted_sha,'验收后分支有新提交，不能合并未验收版本。');
  const {ref,admin,sha:onto}=identity(root);
  guard(ref==='refs/heads/'+target,'请先在项目目录切回派活时的目标分支 '+target);
  clean(root,admin);
  const sha=run.submitted_sha;
  guard(git(root,'merge-base',base,onto)===base,'目标分支历史已变化，请人工核对。');
  const diverged=onto!==base && ![onto,sha].includes(git(root,'merge-base',onto,sha));
  return {onto,target,sha,diverged,files:git(root,'diff','--stat',base,sha),root};
}

export function merge(run,confirmation) {
  const {root,target,onto,sha}=preview(run);
  guard(confirmation.onto===onto && confirmation.sha===sha,'版本已变化，请重新预览。');
  const common=git(root,'merge-base',onto,sha);
  if(common===sha) return onto;
  let commit=sha;
  if(common!==onto){
    // Resolve in the object database. Conflicts leave the user's index and files untouched.
    const tree=git(root,'merge-tree','--write-tree',onto,sha).split('\n')[0];
    commit=git(root,'-c','user.name=WhaleBridge','-c','user.email=whalebridge@localhost',
      'commit-tree',tree,'-p',onto,'-p',sha,'-m','Merge '+run.task_id+' '+run.id+' into '+target);
  }
  guard(branch(root)===target && head(root)===onto,'目标分支已变化，请重新预览。');
  git(root,'merge','--no-overwrite-ignore','--ff-only',commit);
  guard(head(root)===commit,'合并结果已变化，请检查 Git 记录。');
  return commit;
}
