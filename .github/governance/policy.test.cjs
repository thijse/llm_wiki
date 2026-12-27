const assert=require("node:assert/strict");
const test=require("node:test");
const {classify,qualifies,aiApproval,votes,decision}=require("./policy.cjs");
const sha="a".repeat(40),other="b".repeat(40),core=[1643873],time="2026-01-02T00:00:00Z";
const f=(filename,additions=12,deletions=0,previous_filename)=>({filename,additions,deletions,previous_filename});
const u=(id)=>({id,login:"user"+id,type:"User"});
const c=(id,uid,body,created_at=time)=>({id,user:u(uid),body,created_at});
const ai=(id,state,commit_id=sha)=>({id,user:{login:"coderabbitai[bot]",type:"Bot"},state,commit_id,submitted_at:time});
test("risk and promotion",()=>{
 assert.equal(classify([f("src/app.ts")]),"normal");
 assert.equal(classify([f("src/app.ts",501)]),"high");
 assert.equal(classify([f("src/app.ts",1,1,".github/workflows/ci.yml")]),"critical");
 assert.equal(classify([f("mcp-server/package.json")]),"critical");
 assert.ok(qualifies([f("src/app.ts")]));
 assert.ok(!qualifies([f("README.md",100)]));
 assert.ok(!qualifies([f("src/app.test.ts",100)]));
 assert.ok(!qualifies([f("src/app.ts",2)]));
});
test("AI approval is genuine, decisive and current",()=>{
 assert.equal(aiApproval([ai(1,"APPROVED"),ai(2,"CHANGES_REQUESTED")],sha),null);
 assert.equal(aiApproval([ai(1,"APPROVED",other)],sha),null);
 assert.equal(aiApproval([{...ai(1,"APPROVED"),user:u(2)}],sha),null);
 assert.equal(aiApproval([ai(1,"APPROVED")],sha).id,1);
});
test("votes cannot be self approvals, stale or premature",()=>{
 assert.equal(votes([c(1,1,"/approve "+sha),c(2,2,"/approve "+other),c(3,3,"/approve "+sha,"2025-01-01T00:00:00Z")],sha,1,time).length,0);
 assert.equal(votes([c(1,2,"/approve "+sha),c(2,2,"/hold "+sha)],sha,1,time)[0].decision,"hold");
 assert.equal(votes([c(1,2,"/approve "+sha),c(2,2,"/unapprove "+sha)],sha,1,time)[0].decision,"unapprove");
});
test("risk quorum and holds",()=>{
 assert.ok(!decision([{user:u(2),decision:"approve"}],"high",core).ok);
 assert.ok(decision([{user:u(2),decision:"approve"},{user:u(3),decision:"approve"}],"high",core).ok);
 assert.ok(!decision([{user:u(2),decision:"approve"}],"critical",core).ok);
 assert.ok(decision([{user:u(core[0]),decision:"approve"}],"critical",core).ok);
 assert.ok(!decision([{user:u(core[0]),decision:"approve"},{user:u(2),decision:"hold"}],"normal",core).ok);
});
