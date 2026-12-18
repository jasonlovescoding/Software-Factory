import {test} from 'node:test';
import assert from 'node:assert/strict';
import {orchestration} from '../src/autonomy/contract.mjs';
test('model partitions frozen criteria without changing scope, dropping coverage or bypassing gates',()=>{
 const inputs=['a','b','c','d'].map(id=>({id,allow:[id],criteria:[id],visual:false,deps:id==='d'?['a']:[]}));
 const item=(id,covers,deps=[])=>({id,title:id,goal:id,guidance:id,covers,deps});
 const split=(...tasks)=>orchestration({accepted:true,report:'ok',tasks},inputs,true);
 const one=item('one',['a','b']),two=item('two',['c'],['one']),three=item('three',['d'],['two']);
 assert.deepEqual(split(one,two,three)[0].allow,['a','b']);
 for(const bad of [[one,two],[one,two,three,item('four',['a'])],[one,two,{...three,deps:[]}],[{...one,allow:['x']},two,three],[item('all',['a','b','c','d'])],[{...one,deps:['three']},two,three]])assert.throws(()=>split(...bad));
});
