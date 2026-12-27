function classify(files) {
  const critical = /^(?:\.github\/|\.coderabbit\.ya?ml$|GOVERNANCE\.md$|CONTRIBUTING\.md$|AGENTS\.md$|scripts\/|(?:.*\/)?(?:package(?:-lock)?\.json|Cargo\.(?:toml|lock)|build\.rs)$|src-tauri\/(?:capabilities\/|pdfium\/|tauri(?:\.[^/]+)?\.conf\.json$|windows-app-manifest\.xml$)|extension\/manifest\.json$)/i;
  const paths = files.flatMap(f => [f.filename, f.previous_filename].filter(Boolean));
  if (paths.some(p => critical.test(p))) return "critical";
  if (files.length > 20 || files.reduce((n,f)=>n+f.additions+f.deletions,0)>500) return "high";
  return "normal";
}

function qualifies(files) {
  return classify(files)!=="critical" && files.some(f =>
    /^(?:src\/|src-tauri\/src\/|mcp-server\/src\/|extension\/)/.test(f.filename) &&
    /\.(?:tsx?|jsx?|rs|css|html)$/.test(f.filename) &&
    !/(?:^|\/)(?:__tests__|fixtures|test|tests)(?:\/|$)|\.(?:test|spec)\./.test(f.filename) &&
    f.additions+f.deletions>=10);
}

function aiApproval(reviews,sha) {
  const decisive=reviews.filter(r=>r.user?.login==="coderabbitai[bot]" && r.user?.type==="Bot" &&
    r.commit_id===sha && ["APPROVED","CHANGES_REQUESTED","DISMISSED"].includes(r.state))
    .sort((a,b)=>a.id-b.id);
  const last=decisive.at(-1);
  return last?.state==="APPROVED" && Number.isFinite(Date.parse(last.submitted_at)) ? last : null;
}

function votes(comments,sha,authorId,approvedAt) {
  const result=new Map();
  for (const c of [...comments].sort((a,b)=>a.id-b.id)) {
    if(c.user?.type!=="User" || c.user.id===authorId) continue;
    const m=/^\/(approve|hold|unapprove)\s+([0-9a-f]{40})$/i.exec((c.body||"").trim());
    if(!m || m[2].toLowerCase()!==sha.toLowerCase()) continue;
    if(m[1].toLowerCase()==="approve" && Date.parse(c.updated_at||c.created_at)<Date.parse(approvedAt)) continue;
    result.set(c.user.id,{user:c.user,decision:m[1].toLowerCase()});
  }
  return [...result.values()];
}

function decision(eligible,risk,core) {
  const holds=eligible.filter(v=>v.decision==="hold");
  const approvals=eligible.filter(v=>v.decision==="approve");
  const needed=risk==="high"?2:1;
  const coreRequired=risk==="critical";
  const ok=!holds.length && approvals.length>=needed && (!coreRequired||approvals.some(v=>core.includes(v.user.id)));
  return {ok,description:holds.length?"Held by eligible reviewer":ok?"Community approval satisfied":coreRequired?"Core reviewer approval needed":`${approvals.length}/${needed} eligible approvals`};
}

module.exports = { classify, qualifies, aiApproval, votes, decision };
