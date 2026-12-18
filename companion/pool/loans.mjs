import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { replaceFile } from '../state-lock.mjs';
import { PoolError, accountHome, credentialPaths, hasTokenFile, loanBackupPath, restoreLoanFiles, tokenDir } from './state.mjs';

/** Credential loan: the borrower's HOME keeps the conversation, the lender's
 *  token makes the request. Called inside updatePool, so the file swap and the
 *  loan record are one transaction under the pool lock. */
export function beginLoan(pool, { borrower, lender, jobId, pid = process.pid }) {
  const borrowerHome = accountHome(borrower);
  const lenderHome = accountHome(lender);
  const borrowerDir = tokenDir(borrowerHome);
  const existingBackup = credentialPaths(borrowerHome).map(loanBackupPath).find((b) => fs.existsSync(b));
  if (existingBackup) throw new PoolError(`a loan backup already exists for ${borrower}: ${existingBackup}; resolve it before borrowing again`);
  if (!hasTokenFile(lenderHome)) throw new PoolError(`lender ${lender} has no token to lend`);
  const lenderFiles = credentialPaths(lenderHome).filter((p) => fs.existsSync(p));
  const borrowerFiles = credentialPaths(borrowerHome).filter((p) => fs.existsSync(p));
  const hostTokens = borrowerFiles.map((p) => path.basename(p));
  const loan = { id: randomUUID().slice(0, 8), borrower, lender, pid, job_id: jobId || null,
    host_had_token: hostTokens.length > 0, host_tokens: hostTokens, started_at: new Date().toISOString() };
  const moved = [];
  try {
    for (const tb of borrowerFiles) {
      const backup = loanBackupPath(tb);
      replaceFile(tb, backup);
      moved.push([backup, tb]);
    }
    fs.mkdirSync(borrowerDir, { recursive: true });
    for (const tl of lenderFiles) {
      const dest = path.join(borrowerDir, path.basename(tl));
      const tmp = `${dest}.tmp-${process.pid}`;
      fs.copyFileSync(tl, tmp);
      replaceFile(tmp, dest);
    }
  } catch (error) {
    // Put the borrower back exactly as it was before surfacing the failure.
    try {
      for (const tb of credentialPaths(borrowerHome)) fs.rmSync(tb, { force: true });
      for (const [backup, tb] of moved) if (fs.existsSync(backup)) replaceFile(backup, tb);
    } catch {}
    throw error;
  }
  pool.loans.push(loan);
  const lenderAccount = pool.accounts?.find((a) => a.name === lender);
  if (lenderAccount) lenderAccount.last_used_at = loan.started_at;
  const lease = { pid, job_id: jobId || null, started_at: loan.started_at, loan_id: loan.id };
  pool.leases.push({ ...lease, id: randomUUID().slice(0, 8), account: lender, role: 'lender' });
  pool.leases.push({ ...lease, id: randomUUID().slice(0, 8), account: borrower, role: 'run' });
  return loan;
}

/** Restore the tokens and forget the loan and its leases. */
export function endLoan(pool, loanId) {
  const loan = pool.loans.find((l) => l.id === loanId);
  if (!loan) return;
  restoreLoanFiles(loan);
  pool.loans = pool.loans.filter((l) => l.id !== loanId);
  pool.leases = pool.leases.filter((l) => l.loan_id !== loanId);
}

export const accountInLoan = (pool, name) => pool.loans.some((l) => l.borrower === name || l.lender === name);
