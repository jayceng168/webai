import {useState,useRef,useEffect,type FormEvent} from 'react';
import {X,UserRound,LogOut,KeyRound} from 'lucide-react';
import {message,post,type Member} from './api';
export type AccountMode='login'|'register'|'profile'|'password';
export function Account({user,initial,close,change}:{user:Member|null;initial:AccountMode;close:()=>void;change:(user:Member|null)=>void}){
 const modal=useRef<HTMLDialogElement>(null);const [mode,setMode]=useState(initial);const [busy,setBusy]=useState(false);const [error,setError]=useState('');
 useEffect(()=>{modal.current?.showModal()},[]);
 const title={register:'注册账号',login:'登录',profile:'我的账号',password:'修改密码'}[mode];
 function select(next:AccountMode){setMode(next);setError('')}
 async function submit(event:FormEvent<HTMLFormElement>){
 event.preventDefault();const values=Object.fromEntries(new FormData(event.currentTarget));
 if(mode!=='login'&&values.password!==values.repeat){setError('两次输入的密码不一致。');return}
 setBusy(true);setError('');
 try{const result=await post<{user:Member|null}>(mode==='profile'?'logout':mode,{name:values.name,password:values.password,previous:values.previous});change(result.user);close()}catch(err){setError(message(err))}finally{setBusy(false)}
 }
 return <dialog ref={modal} className="account" onCancel={e=>{if(busy)e.preventDefault();else close()}} aria-labelledby="account-title"><div className="head"><h2 id="account-title"><UserRound/>{title}</h2><button disabled={busy} aria-label="关闭账号窗口" onClick={close}><X/></button></div>
 <form key={mode} onSubmit={submit}>
 {mode==='profile'?<><strong>{user?.name}</strong><p>{user?.admin?'管理员':'普通用户'} · 登录有效期 7 天</p><button type="button" className="reset" onClick={()=>select('password')}><KeyRound/>修改密码</button><button className="solid" disabled={busy}><LogOut/>退出登录</button></>:<>
 {mode==='password'?<label>原密码<input required type="password" name="previous" autoComplete="current-password"/></label>:<label>用户名<input name="name" required minLength={2} maxLength={24} autoComplete="username" placeholder="2 至 24 位文字、数字、下划线或短横线"/></label>}
 <label>{mode==='password'?'新密码':'密码'}<input type="password" name="password" required minLength={8} maxLength={128} autoComplete={mode==='login'?'current-password':'new-password'} placeholder="至少 8 个字符"/></label>
 {mode!=='login'&&<label>确认密码<input name="repeat" required type="password" autoComplete="new-password"/></label>}
 {mode==='register'&&<small>用户名将显示在你公开的照片旁，请避免使用真实姓名或地址。</small>}
 <button className="solid" disabled={busy}>{busy?'处理中…':title}</button>
 <button type="button" disabled={busy} onClick={()=>select(mode==='login'?'register':'login')}>{mode==='login'?'还没有账号？立即注册':'已有账号？返回登录'}</button>
 </>}
 {error&&<div role="alert">{error}</div>}
 </form></dialog>
}
