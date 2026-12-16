import {describe,it,expect,vi} from 'vitest';
import type {PoolClient} from 'pg';
import {syncClosedSubcontractOperationTx} from './subcontract-operation-completion.repository';

describe('external completion preserves revision and legacy scopes',()=>{
  const base={active:true,status:'TODO',kind:'SOUS_TRAITANCE',target:20};
  it.each([null,{...base,active:false},{...base,kind:'ASSEMBLAGE'},{...base,status:'CANCELLED'},{...base,status:'BLOCKED'}])('does not write for ineligible canonical scope %j',async row=>{
    const query=vi.fn(async()=>({rows:row?[row]:[]}));
    expect(await syncClosedSubcontractOperationTx({query} as unknown as PoolClient,'operation',1)).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('keeps prior evidence and performs no second mutation',async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[base]}).mockResolvedValueOnce({rows:[{id:'proof'}]});
    expect(await syncClosedSubcontractOperationTx({query} as unknown as PoolClient,'operation',1)).toBe(false);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls.some(([sql])=>/\b(INSERT|UPDATE|DELETE)\b/.test(sql.replace('FOR UPDATE','')))).toBe(false);
  });
  it('requires explicit review instead of overwriting compensated legacy output',async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[base]}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{id:'legacy'}]})
      .mockResolvedValueOnce({rows:[{installed:true}]}).mockResolvedValueOnce({rows:[{reviewed:false}]});
    expect(await syncClosedSubcontractOperationTx({query} as unknown as PoolClient,'operation',1)).toBe(false);
    expect(query).toHaveBeenCalledTimes(5);
    expect(query.mock.calls[4]).toEqual([expect.stringContaining('subcontract_local_output_reviewed'),['operation']]);
  });
  it('refuses to complete a legacy declaration before the review function is installed',async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[base]}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{id:'legacy'}]})
      .mockResolvedValueOnce({rows:[{installed:false}]});
    expect(await syncClosedSubcontractOperationTx({query} as unknown as PoolClient,'operation',1)).toBe(false);
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[3][0]).toContain('to_regprocedure');
  });
  it('still requires dispatch and receipt evidence when the erroneous quantity was fully reviewed',async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[base]}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{id:'legacy'}]})
      .mockResolvedValueOnce({rows:[{installed:true}]}).mockResolvedValueOnce({rows:[{reviewed:true}]}).mockResolvedValueOnce({rows:[{id:'undispatched'}]});
    expect(await syncClosedSubcontractOperationTx({query} as unknown as PoolClient,'operation',1)).toBe(false);
    expect(query).toHaveBeenCalledTimes(6);
    expect(query.mock.calls[5][0]).toContain('subcontract_work_package_ledger');
  });
});
