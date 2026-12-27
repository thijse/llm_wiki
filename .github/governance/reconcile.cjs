// Trusted default-branch code only. Never check out a PR or execute its contents.
const fs = require("node:fs");
const { classify, qualifies, aiApproval, votes, decision } = require("./policy.cjs");
const cfg = JSON.parse(fs.readFileSync(__dirname + "/config.json", "utf8"));
const repo = process.env.GITHUB_REPOSITORY;
const api = process.env.GITHUB_API_URL || "https://api.github.com";
const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH,"utf8"));
const active = process.env.COMMUNITY_START_AT;
const auto = process.env.COMMUNITY_AUTO_MERGE === "true";
const token = process.env.GH_TOKEN;
if (!token || !repo) throw Error("Missing GitHub environment");
const validStart = active && Number.isFinite(Date.parse(active));
const prefix = "/repos/" + repo;
const contexts = ["community/ai","community/approval"];
async function request(path, method="GET", body) {
  const response = await fetch(api+path,{method,headers:{
    Authorization:"Bearer "+token, Accept:"application/vnd.github+json",
    "X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json"
  },body:body===undefined?undefined:JSON.stringify(body)});
  if(!response.ok) throw Error(method+" "+path+" failed: "+response.status+" "+(await response.text()).slice(0,500));
  return response.status===204?null:response.json();
}
async function pages(path,key) {
  const all=[];
  for(let page=1;page<=100;page++){
    const data=await request(path+(path.includes("?")?"&":"?")+"per_page=100&page="+page);
    const rows=key?data[key]:data;
    if(!Array.isArray(rows)) throw Error("Unexpected pagination response");
    all.push(...rows);
    if(rows.length<100) return all;
  }
  throw Error("Pagination limit reached; refusing partial data");
}
async function files(pr) {
  if(pr.changed_files>3000) throw Error("Too many files to evaluate");
  const result=await pages(prefix+"/pulls/"+pr.number+"/files");
  if(result.length!==pr.changed_files) throw Error("Incomplete changed-file list");
  return result;
}
const eligibility=new Map();
let closed;
async function eligible(user) {
  if(user.type!=="User" || cfg.excluded_user_ids.includes(user.id)) return false;
  if(cfg.core_user_ids.includes(user.id)) return true;
  if(!validStart) return false;
  if(eligibility.has(user.id)) return eligibility.get(user.id);
  // No write permissions or mutable membership records. GitHub's merge history is the registry.
  closed ||= await pages(prefix+"/pulls?state=closed&base=main&sort=updated&direction=desc");
  let qualified=false;
  for(const p of closed){
    if(p.user?.id!==user.id || !p.merged_at || Date.parse(p.merged_at)<Date.parse(active)) continue;
    const detail=await request(prefix+"/pulls/"+p.number);
    if(detail.merged && qualifies(await files(detail))) {qualified=true;break;}
  }
  eligibility.set(user.id,qualified);
  return qualified;
}
async function publish(sha,context,state,description) {
  // Avoid the 1000 statuses per SHA/context limit and needless event noise.
  const combined=await request(prefix+"/commits/"+sha+"/status");
  const current=combined.statuses.find(s=>s.context===context && s.creator?.login==="github-actions[bot]");
  if(current?.state===state && current.description===description) return;
  await request(prefix+"/statuses/"+sha,"POST",{context,state,description:description.slice(0,140),
    target_url:"https://github.com/"+repo+"/actions/runs/"+process.env.GITHUB_RUN_ID});
}
async function gate(pr) {
  const sha=pr.head.sha;
  if(pr.draft || !validStart) {
    for(const context of contexts) await publish(sha,context,"pending",pr.draft?"Draft pull request":"Community policy not activated");
    return;
  }
  const changed=await files(pr);
  const risk=classify(changed);
  const reviews=await pages(prefix+"/pulls/"+pr.number+"/reviews");
  const ai=aiApproval(reviews,sha);
  await publish(sha,contexts[0],ai?"success":"pending",ai?"CodeRabbit approved current commit":"Awaiting current-commit CodeRabbit approval");
  if(!ai) {
    await publish(sha,contexts[1],"pending","AI approval must come first");
    return;
  }
  const comments=await pages(prefix+"/issues/"+pr.number+"/comments");
  const accepted=[];
  for(const v of votes(comments,sha,pr.user.id,ai.submitted_at)) if(await eligible(v.user)) accepted.push(v);
  const result=decision(accepted,risk,cfg.core_user_ids);
  await publish(sha,contexts[1],result.ok?"success":"pending",result.description);
  console.log("PR #"+pr.number+": "+risk+"; "+result.description);
  // Critical changes are never merged by this bot. Native CODEOWNERS must protect them.
  if(!auto || !result.ok || risk==="critical") return;
  // Verify a successful CI run for this exact fork, branch and head, even if rulesets are misconfigured.
  const runs=await pages(prefix+"/actions/workflows/ci.yml/runs?event=pull_request&head_sha="+sha,"workflow_runs");
  const latest=runs.filter(r=>r.head_sha===sha && r.head_repository?.id===pr.head.repo?.id &&
    r.head_branch===pr.head.ref && r.event==="pull_request").sort((a,b)=>b.id-a.id)[0];
  if(latest?.conclusion!=="success" || latest.status!=="completed") return;
  // Re-read PR and review/votes immediately before merging; SHA precondition rejects new commits.
  const fresh=await request(prefix+"/pulls/"+pr.number);
  if(fresh.state!=="open" || fresh.draft || fresh.base.ref!=="main" || fresh.head.sha!==sha ||
     fresh.mergeable_state!=="clean") return;
  const freshAI=aiApproval(await pages(prefix+"/pulls/"+pr.number+"/reviews"),sha);
  if(!freshAI) {
    await publish(sha,contexts[0],"pending","AI approval withdrawn");return;
  }
  const freshVotes=[];
  for(const v of votes(await pages(prefix+"/issues/"+pr.number+"/comments"),sha,pr.user.id,freshAI.submitted_at))
    if(await eligible(v.user)) freshVotes.push(v);
  const final=decision(freshVotes,risk,cfg.core_user_ids);
  if(!final.ok){await publish(sha,contexts[1],"pending",final.description);return;}
  // Branch protection enforces up-to-date required CI and codeowner rules at the merge boundary.
  const merged=await request(prefix+"/pulls/"+pr.number+"/merge","PUT",{sha,merge_method:"squash"});
  if(!merged.merged) throw Error("GitHub refused merge: "+merged.message);
  console.log("Merged PR #"+pr.number);
}
async function main(){
  const number=event.pull_request?.number || (event.issue?.pull_request && event.issue.number);
  const candidates=number?[await request(prefix+"/pulls/"+number)]:await pages(prefix+"/pulls?state=open&base=main");
  // Status contexts are attached to a commit, not a PR. Fail closed if two open PRs share a SHA.
  const all=number?await pages(prefix+"/pulls?state=open&base=main"):candidates;
  let failed=false;
  for(const candidate of candidates) {
    const pr=number?candidate:await request(prefix+"/pulls/"+candidate.number);
    if(pr.state!=="open" || pr.base.ref!=="main") continue;
    try{
      if(all.filter(p=>p.head.sha===pr.head.sha).length!==1){
        for(const context of contexts) await publish(pr.head.sha,context,"pending","Ambiguous shared head SHA");
        continue;
      }
      await gate(pr);
    }catch(error){
      failed=true;
      console.error("PR #"+pr.number+": "+error.message);
      for(const context of contexts){
        try{await publish(pr.head.sha,context,"error","Governance evaluation failed; retry required");}
        catch(e){console.error(e.message);}
      }
    }
  }
  if(failed) process.exitCode=1;
}
main().catch(e=>{console.error(e);process.exitCode=1;});
