import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import {Router,type Request,type Response,type RequestHandler} from 'express';
import {db,digest,type User} from './community.js';

export const accounts=Router();
const ttl=7*86400000;
const cookie={httpOnly:true,sameSite:'strict' as const,path:'/',secure:process.env.NODE_ENV==='production'};
function session(req:Request){return digest(req.headers.cookie?.match(/(?:^|;\s*)detective=([a-f0-9]{64})(?:;|$)/)?.[1]??'')}
export function currentUser(req:Request){return db.prepare<[string,number],User>('SELECT u.id,u.name,u.admin FROM users u JOIN sessions s ON u.id=s.uid WHERE s.hash=? AND s.expires>?').get(session(req),Date.now())}
export const signedIn:RequestHandler=(req,res,next)=>{const user=currentUser(req);if(!user){res.status(401).json({error:'请先登录账号。'});return}res.locals.user=user;next()};
function signIn(req:Request,res:Response,user:User){
 const token=randomBytes(32).toString('hex');
 db.transaction(()=>{
 db.prepare('DELETE FROM sessions WHERE hash=? OR expires<=?').run(session(req),Date.now());
 db.prepare('INSERT INTO sessions(hash,uid,expires) VALUES(?,?,?)').run(digest(token),user.id,Date.now()+ttl);
 })();res.cookie('detective',token,{...cookie,maxAge:ttl});res.json({user:{id:user.id,name:user.name,admin:user.admin}});
}
function derive(password:string,salt:string){return new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,64,{N:32768,r:8,p:2,maxmem:64*1024*1024},(err,buffer)=>err?reject(err):resolve(buffer)))}
async function hash(password:string){const salt=randomBytes(16).toString('hex');return salt+':'+(await derive(password,salt)).toString('hex')}
async function matches(input:string,password:string){const [salt,encoded]=password.split(':');const actual=await derive(input,salt);return !!encoded&&timingSafeEqual(actual,Buffer.from(encoded,'hex'))}
const attempts=new Map<string,{expires:number;count:number}>();
const limit:RequestHandler=(req,res,next)=>{
 const now=Date.now();for(const [key,entry]of attempts)if(entry.expires<now)attempts.delete(key);
 const key=req.ip??'';const entry=attempts.get(key)??{expires:now+60000,count:0};attempts.set(key,entry);
 if(++entry.count>24){res.status(429).json({error:'操作过于频繁，请一分钟后重试。'});return}next();
};
accounts.get('/session',(req,res)=>{res.json({user:currentUser(req)??null})});
accounts.post('/logout',(req,res)=>{db.prepare('DELETE FROM sessions WHERE hash=?').run(session(req));res.clearCookie('detective',cookie);res.json({user:null})});
accounts.post(['/register','/login','/password'],limit,async(req,res)=>{
 const {name,password,previous}=req.body??{};
 if(typeof password!=='string'||password.length<8||password.length>128||!password.trim()){res.status(400).json({error:'密码需要 8 至 128 个字符。'});return}
 if(req.path==='/password'){
 const user=currentUser(req);const row=user&&db.prepare<[number],{password:string}>('SELECT password FROM users WHERE id=?').get(user.id);
 if(!user||!row||typeof previous!=='string'||!await matches(previous,row.password)){res.status(403).json({error:'原密码错误或登录已过期。'});return}
 const updated=await hash(password);
 const ok=db.transaction(()=>{
 if(!db.prepare('UPDATE users SET password=? WHERE id=? AND password=?').run(updated,user.id,row.password).changes)return false;
 db.prepare('DELETE FROM sessions WHERE uid=?').run(user.id);return true;
 })();if(!ok){res.status(409).json({error:'账户已变更，请重新登录。'});return}signIn(req,res,user);return;
 }
 const display=typeof name==='string'?name.normalize('NFKC').trim():'';
 if(!/^[\p{L}\p{N}_-]{2,24}$/u.test(display)){res.status(400).json({error:'用户名需为 2 至 24 位文字、数字、下划线或短横线。'});return}
 const login=display.toLowerCase();
 if(req.path==='/register'){
 const created=db.prepare('INSERT OR IGNORE INTO users(name,login,password) VALUES(?,?,?)').run(display,login,await hash(password));
 if(!created.changes){res.status(409).json({error:'用户名已被使用，请换一个。'});return}
 signIn(req,res,{id:Number(created.lastInsertRowid),name:display,admin:0});return;
 }
 const row=db.prepare<[string],User&{password:string}>('SELECT id,name,password,admin FROM users WHERE login=?').get(login);
 const valid=await matches(password,row?.password??'missing');
 if(!row||!valid||!db.prepare('SELECT 1 FROM users WHERE id=? AND password=?').get(row.id,row.password)){res.status(401).json({error:'用户名或密码错误。'});return}
 signIn(req,res,row);
});
