import { registryFor } from './vistos-source-model.js';

const column = (key, label, type = 'text', disclosure = 'operational') => ({ key, label, type, disclosure });
const identity = [column('Id', 'ID', 'id')];
const dates = [column('Created', 'Vytvořeno', 'datetime'), column('Modified', 'Změněno', 'datetime')];
const named = [column('Name', 'Název')];
const ref = (key, label, disclosure = 'operational') => column(key, label, 'reference', disclosure);
const amount = (key, label) => column(key, label, 'decimal', 'financial');
const contact = [column('Email1', 'E-mail', 'text', 'personal'), column('EmailInvoicing', 'Fakturační e-mail', 'text', 'personal'),
  column('Phone', 'Telefon', 'text', 'personal'), column('Mobile', 'Mobil', 'text', 'personal')];
const address = [column('BillingAddressStreet', 'Ulice'), column('BillingAddressCity', 'Město'), column('BillingAddressPostalCode', 'PSČ')];

// These are display candidates, never mappings inferred from Excel headings.
// A field is requested only when the exact entity's live schema declares it.
// Company is intentionally different from the existing DirectoryWithBranch view.
export const VISTOS_MODULE_ENTITIES = Object.freeze([
  { entity: 'Company', label: 'Firmy', columns: [...identity, ...named, column('RegNumber', 'IČO'), column('VATNumber', 'DIČ'), ...address, ...contact, ...dates] },
  { entity: 'DirectoryBranch', label: 'Pobočky', columns: [...identity, ...named, ref('Parent_FK', 'Nadřazený subjekt'), ...address, ...contact, ...dates] },
  { entity: 'Contact', label: 'Kontakty', requiredRight: 'personal', directory: true, nativeModule: 'vistos',
    columns: [...identity, column('FirstName', 'Jméno', 'text', 'personal'), column('MiddleName', 'Další jméno', 'text', 'personal'),
      column('LastName', 'Příjmení', 'text', 'personal'), ...contact, ref('Parent_FK', 'Subjekt'),
      column('DoNotWorkCompany', 'Už nepracuje ve firmě', 'boolean', 'personal'), ...dates] },
  { entity: 'Contract', label: 'Smlouvy', requiredRight: 'finance', requiredModule: 'collection-routes', nativeModule: 'collection-routes',
    columns: [...identity, column('ContractNumber', 'Číslo smlouvy'), ...named, ref('Directory_FK', 'Subjekt'), ref('Status_FK', 'Stav'),
      column('StartDate', 'Platnost od', 'date'), column('EndDate', 'Platnost do', 'date'), ...dates] },
  { entity: 'ContractRow', label: 'Položky smluv', requiredRight: 'finance', requiredModule: 'collection-routes', nativeModule: 'collection-routes',
    columns: [...identity, ref('Contract_FK', 'Smlouva'), ...named, ref('Product_FK', 'Položka'),
      column('Quantity', 'Množství', 'decimal'), ref('UOM_FK', 'Jednotka'), ...dates] },
  { entity: 'ServiceList', label: 'Zakázkové listy',
    columns: [...identity, column('Number', 'Číslo'), ref('CustomerCompany_FK', 'Zákazník'), ref('CustomerBranch_FK', 'Provozovna'),
      ref('Status_FK', 'Stav'), column('DateStart', 'Plánovaný začátek', 'datetime'), column('DateEnd', 'Plánovaný konec', 'datetime'),
      ref('Vozidlo_FK', 'Vozidlo'), ref('RidicContact_FK', 'Řidič', 'personal'), ...dates] },
  { entity: 'ServiceListItem', label: 'Položky zakázek',
    columns: [...identity, ref('ServiceList_FK', 'Zakázkový list'), ...named, column('Description', 'Popis'),
      column('Quantity', 'Množství', 'decimal'), ref('UOM_FK', 'Jednotka'), ref('Product_FK', 'Položka'),
      amount('UnitPrice', 'Jednotková cena'), amount('PriceWithTax', 'Položka s DPH'), ref('Currency_FK', 'Měna', 'financial'), ...dates] },
  { entity: 'InvoiceIssued', label: 'Vydané faktury', requiredRight: 'finance', receivables: true, nativeModule: 'receivables',
    columns: [...identity, column('InvoiceNumber', 'Číslo faktury', 'text', 'financial'), ref('Currency_FK', 'Měna', 'financial'),
      amount('PriceWithTax', 'Částka s DPH'), amount('AmountPaid', 'Evidované úhrady'), amount('RemainToPay', 'Zůstatek Vistos'),
      column('IsPaid', 'Příznak úhrady', 'boolean', 'financial'), column('Modified', 'Změněno', 'datetime', 'financial')] },
  { entity: 'Payment', label: 'Platby', requiredRight: 'finance', receivables: true,
    columns: [...identity, ref('InvoiceIssued_FK', 'Faktura', 'financial'), column('Date', 'Datum evidence Vistos', 'date', 'financial'),
      amount('Amount', 'Částka alokace'), ref('Currency_FK', 'Měna', 'financial'), ref('PaymentType_FK', 'Směr platby', 'financial'),
      ref('Type_FK', 'Způsob platby', 'financial'), ref('BusinessUnit_FK', 'Firma platby', 'financial'),
      column('Modified', 'Změněno', 'datetime', 'financial')] },
  { entity: 'Vehicle', label: 'Vozidla', requiredModule: 'fleet', nativeModule: 'fleet',
    columns: [...identity, ...named, column('RegistrationPlate', 'Registrační značka'),
      column('VIN', 'VIN (posledních 6 znaků)'), ref('Stavvozidla_FK', 'Stav vozidla'),
      column('StartingDate', 'Zařazeno', 'date'), column('EliminatedDate', 'Vyřazeno', 'date'), ...dates] },
  { entity: 'AnalysesIvo', label: 'Rozbory', columns: [...identity, column('Number', 'Číslo'), ...named,
    ref('CustomerCompany_FK', 'Zákazník'), ref('ServiceList_FK', 'Zakázkový list'), ref('Status_FK', 'Stav'),
    column('DateOfAnalysis', 'Datum rozboru', 'date'), ...dates] },
  { entity: 'DirectoryWithBranch', label: 'Adresář firem a poboček', directory: true, nativeModule: 'vistos',
    columns: [...identity, ...named, column('c_ShortName', 'Zkrácený název'), column('RegNumber', 'IČO'), column('VATNumber', 'DIČ'),
      ...address, ...contact, ref('Parent_FK', 'Nadřazený subjekt'), ...dates] }
].map(definition => Object.freeze({ ...definition, columns: Object.freeze(definition.columns.map(item => {
  const registered = registryFor(definition.entity)[item.key];
  return Object.freeze({ ...item, ...(registered ? { label: registered.label, disclosure: registered.disclosure } : {}) });
})) })));

export function vistosModuleDefinition(entity) {
  return VISTOS_MODULE_ENTITIES.find(definition => definition.entity === entity) || null;
}

export function visibleVistosModuleColumns(definition, rights) {
  return definition.columns.filter(item => item.disclosure === 'operational'
    || item.disclosure === 'personal' && rights.personal
    || item.disclosure === 'financial' && rights.finance);
}
