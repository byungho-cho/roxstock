import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {KisLiveService} from '../realtime/kis-live.js';

const morning=Date.parse('2026-12-02T00:26:00Z');
function replace(t:TestContext,target:any,key:string,value:unknown) {
    const old=target[key];target[key]=value;
    t.after(()=>{if(old===undefined)delete target[key];else target[key]=old;});
}
function running(service:KisLiveService) {
    const state=service as any;
    state.logicalDesired=()=>['TOTAL:005930'];
    state.lease=async()=>true;
    state.seed=()=>{};
    state.connectedAt=morning-120001;
    state.lastMessage=morning;
    state.subscribed=new Set(['KRX:005930','NXT:005930']);
    state.socket={readyState:1,close(){this.readyState=3;}};
    state.state='CONNECTED';
    return state;
}

test('provider pings cannot hide trade silence; recovery preserves the last quote and backs off',async t=>{
    t.mock.timers.enable({apis:['Date'],now:morning});
    const service=new KisLiveService(true),state=running(service);
    const quote={symbol:'005930',market:'KRX',price:195500,change:-3800,rate:-1.98,observedAt:'2026-12-01T03:41:26Z',receivedAt:morning-86400000,source:'KIS'};
    state.quotes.set('KRX:005930',quote);
    let connections=0;
    state.connect=async()=>{connections++;state.socket={readyState:1};state.connectedAt=Date.now();state.lastMessage=Date.now();return true;};
    state.subscribed.clear();
    state.subscribed.add('KRX:005930');
    state.desired=()=>['KRX:005930'];
    await state.cycle();
    assert.equal(service.state,'RECONNECTING');
    assert.equal(service.diagnostics().lastError,'NO_TRADES');
    assert.equal(state.quotes.get('KRX:005930'),quote);
    await state.cycle();assert.equal(connections,0,'retry backoff applies');
    t.mock.timers.tick(2001);
    state.command=async(key:string)=>state.subscribed.add(key);
    await state.cycle();assert.equal(connections,1);
    assert.notEqual(service.snapshot('KRX',['005930']).quotes[0]!.status,'LIVE','old quote is not promoted by reconnection');
});

test('recent actual trades and closed markets do not trigger silence reconnections',async t=>{
    t.mock.timers.enable({apis:['Date'],now:morning});
    const service=new KisLiveService(true),state=running(service);
    state.lastTrade=morning-1000;
    await state.cycle();assert.equal(service.state,'CONNECTED');
    t.mock.timers.setTime(Date.parse('2026-12-02T12:30:00Z'));
    state.connectedAt=Date.now()-300000;state.lastMessage=Date.now();state.tradingOpen=false;
    await state.cycle();assert.equal(service.state,'CONNECTED');
    assert.equal(service.diagnostics().lastError,null);
});

test('a missing socket close event stops blocking reconnection after the bounded grace period',async t=>{
    t.mock.timers.enable({apis:['Date'],now:morning});
    const service=new KisLiveService(true),state=service as any;
    state.logicalDesired=()=>['TOTAL:005930'];
    state.closingSocket={readyState:2};state.closingSince=morning;
    t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({approval_key:'fixture-only'})));
    replace(t,process.env,'KIS_APP_KEY','fixture-key');
    replace(t,process.env,'KIS_APP_SECRET','fixture-secret');
    let created=0;
    class Socket extends EventTarget {
        readyState=0;
        constructor(_url:string){super();created++;queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));});}
    }
    replace(t,globalThis,'WebSocket',Socket);
    assert.equal(await state.connect(),false);assert.equal(created,0);
    t.mock.timers.tick(15001);
    assert.equal(await state.connect(),true);assert.equal(created,1);
    assert.equal(service.diagnostics().lastError,'CLOSING_TIMEOUT');
    assert.equal(service.diagnostics().closingSocketState,null);
});

test('socket errors recover immediately and malformed frames expose only bounded safe diagnostics',async t=>{
    t.mock.timers.enable({apis:['Date'],now:morning});
    const reports:unknown[]=[];
    const service=new KisLiveService(true,d=>reports.push(d)),state=service as any;
    state.logicalDesired=()=>['TOTAL:005930'];
    t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({approval_key:'secret-approval-value'})));
    replace(t,process.env,'KIS_APP_KEY','secret-app-key');
    replace(t,process.env,'KIS_APP_SECRET','secret-app-secret');
    class Socket extends EventTarget {
        readyState=0;
        constructor(_url:string){super();queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));});}
        close(){this.readyState=3;}
    }
    replace(t,globalThis,'WebSocket',Socket);
    await state.connect();
    const socket=state.socket;
    socket.dispatchEvent(new MessageEvent('message',{data:'private-provider-payload'}));
    socket.dispatchEvent(new MessageEvent('message',{data:'private-provider-payload'}));
    assert.equal(service.diagnostics().frameErrors,2);
    assert.equal(reports.length,1,'identical errors are rate limited');
    socket.dispatchEvent(new Event('error'));
    assert.equal(service.state,'RECONNECTING');assert.equal(state.socket,undefined);
    assert.equal(service.diagnostics().lastError,'SOCKET_ERROR');
    const json=JSON.stringify(service.snapshot('KRX',['005930']));
    for(const secret of ['secret-approval-value','secret-app-key','secret-app-secret','private-provider-payload'])assert.equal(json.includes(secret),false);
    assert.equal(JSON.stringify(reports).includes('secret-'),false);
    socket.dispatchEvent(new Event('error'));
    assert.equal(reports.length,2,'detached socket callbacks are ignored');
});
