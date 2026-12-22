import PDFDocument from "pdfkit";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { readReworkSheet } from "../repository/index-rework-route";

export async function makeIndexReworkSheet(id:number){
  const sheet=await readReworkSheet(pool,id);
  if(!sheet)throw new HttpError(404,"INDEX_REWORK_NOT_FOUND","Aucune fiche de reprise pour cet OF.");
  const {detail:d,numero}=sheet;
  const doc=new PDFDocument({size:"A4",margin:40,info:{Title:"Fiche suiveuse de reprise "+numero}});
  const chunks:Buffer[]=[];
  const output=new Promise<Buffer>((resolve,reject)=>{
    doc.on("data",chunk=>chunks.push(chunk));
    doc.once("error",reject);
    doc.once("end",()=>resolve(Buffer.concat(chunks)));
  });
  const clean=(v:string|null|undefined)=>v?.replace(/[\x00-\x1f]/g," ").trim()||"Non renseigné";
  const line=(label:string,value:string|null|undefined)=>{
    doc.font("Helvetica-Bold").fillColor("#39635f").fontSize(9).text(label.toLocaleUpperCase("fr-FR"),40,doc.y);
    doc.moveDown(.18).font("Helvetica").fillColor("#142d39").fontSize(12).text(clean(value),40,doc.y,{width:508}).moveDown(.55);
  };
  const pageHeader=()=>{
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#20695b").text("CROIX ROUSSE PRÉCISION     /     ATELIER",40,40);
    doc.fontSize(22).fillColor("#142d39").text("Fiche suiveuse de reprise",40,66);
    doc.fontSize(13).text(numero+"    /    "+d.code,40,100,{width:510});
    doc.moveDown(.65);
  };
  pageHeader();
  line("OF en commande",d.original);
  line("Désignation",d.designation);
  line("Client",d.client);
  line("Changement d’indice","Ancien indice "+d.previous+"    /    Nouvel indice "+d.target);
  line("Quantité de reprise",d.total+" pièces   ·   Besoin initial "+d.needed+"   ·   Estimation "+d.minutes+" min");
  line("Consigne de reprise",d.reason);
  doc.fontSize(10).text("Document de suivi interne. La libération des pièces reste soumise au contrôle.",40,doc.y);
  doc.moveDown(1.2);
  for(const [i,l] of d.lots.entries()){
    if(doc.y>600){doc.addPage();pageHeader()}
    doc.moveTo(40,doc.y).lineTo(550,doc.y).strokeColor("#8cb6aa").stroke();
    doc.moveDown(.8).font("Helvetica-Bold").fontSize(13).fillColor("#142d39")
      .text("Lot "+(i+1)+" / "+d.lots.length+"    ·    "+clean(l.lot_code)+"    ·    "+l.quantity+" pièces",40,doc.y).moveDown(.7);
    const refs=(type:string)=>l.refs.filter(r=>r.type===type).map(r=>r.value);
    const values=(rows:(string|null)[])=>[...new Set(rows.filter(Boolean))].join("  /  ");
    line(l.scope==="OLD"?"Affaire d’origine · OLD":"OF d’origine · NEW",values(l.scope==="OLD"?refs("AFFAIRE"):[...l.orders,...refs("OF")]));
    line("Lot matière",values([l.mp_reference,...refs("MP_LOT")]));
    line("Lot de traitement",values([l.tr_reference,...refs("TRAITEMENT_LOT")]));
    for(const r of l.refs){
      if(["MP_LOT","TRAITEMENT_LOT",l.scope==="OLD"?"AFFAIRE":"OF"].includes(r.type))continue;
      line(r.type.replace(/_/g," "),r.value);
    }
    doc.moveDown(.6);
  }
  doc.end();
  return output;
}
