// Word lists for dictionary fakes. Every entry must stay unique within its list:
// a duplicate would make two picks produce the same fake.

export const FIRST_NAMES = [
	'Aada', 'Aapo', 'Aarne', 'Aatu', 'Aili', 'Aino', 'Aleksi', 'Alli', 'Anja', 'Anneli',
	'Antero', 'Antti', 'Arja', 'Armas', 'Arto', 'Asko', 'Eelis', 'Eemeli', 'Eero', 'Eetu',
	'Eila', 'Eino', 'Eija', 'Elina', 'Elli', 'Elsa', 'Emma', 'Erkki', 'Esa', 'Esko',
	'Eveliina', 'Hanna', 'Hannu', 'Harri', 'Heikki', 'Heli', 'Helmi', 'Henna', 'Hilkka', 'Iida',
	'Ilkka', 'Ilmari', 'Ilona', 'Inkeri', 'Irja', 'Isto', 'Jaakko', 'Jani', 'Janne', 'Jari',
	'Jenni', 'Johanna', 'Joni', 'Jorma', 'Jouko', 'Juha', 'Juho', 'Jukka', 'Jussi', 'Kaarina',
	'Kaija', 'Kalle', 'Kari', 'Katja', 'Kerttu', 'Kimmo', 'Kirsi', 'Kristiina', 'Kyösti', 'Laura',
	'Lauri', 'Leena', 'Leevi', 'Liisa', 'Lotta', 'Lyyli', 'Maija', 'Marja', 'Markku', 'Marko',
	'Martti', 'Matias', 'Matti', 'Merja', 'Miika', 'Mikko', 'Milla', 'Minna', 'Mirja', 'Mortti',
	'Niilo', 'Niina', 'Nooa', 'Olavi', 'Olli', 'Onni', 'Orvokki', 'Ossi', 'Otto', 'Paavo',
	'Päivi', 'Pasi', 'Pekka', 'Pentti', 'Petri', 'Pirjo', 'Pirkko', 'Raija', 'Raimo', 'Raili',
	'Reijo', 'Riikka', 'Riitta', 'Risto', 'Ronja', 'Saara', 'Sakari', 'Sami', 'Sanna', 'Santeri',
	'Satu', 'Seppo', 'Siiri', 'Sirpa', 'Sisko', 'Sofia', 'Sulo', 'Suvi', 'Taavetti', 'Taisto',
	'Tapani', 'Tapio', 'Tarja', 'Teemu', 'Terhi', 'Tiina', 'Timo', 'Toivo', 'Tomi', 'Tuija',
	'Tuomas', 'Tuula', 'Tyyne', 'Unto', 'Urho', 'Ursula', 'Valtteri', 'Veikko', 'Veli', 'Venla',
	'Vesa', 'Vilho', 'Ville', 'Virpi', 'Väinö', 'Ylermi', 'Yrjö', 'Aune', 'Elmeri', 'Hilma',
];

export const LAST_NAMES = [
	'Aalto', 'Ahonen', 'Airaksinen', 'Anttila', 'Aro', 'Backman', 'Eklund', 'Eskola', 'Halonen', 'Hakala',
	'Hakkarainen', 'Hämäläinen', 'Hannula', 'Harju', 'Heikkilä', 'Heino', 'Heinonen', 'Hiltunen', 'Hirvonen', 'Holappa',
	'Honkanen', 'Huttunen', 'Hyvönen', 'Ikonen', 'Immonen', 'Jaakkola', 'Jokela', 'Jokinen', 'Juntunen', 'Jussila',
	'Kallio', 'Kangas', 'Karjalainen', 'Karvonen', 'Kauppinen', 'Kemppainen', 'Keskinen', 'Kettunen', 'Kinnunen', 'Kivelä',
	'Koivisto', 'Kokko', 'Koponen', 'Korhonen', 'Koskela', 'Koskinen', 'Kosonen', 'Kulmala', 'Kuusela', 'Laakso',
	'Lahtinen', 'Laine', 'Lampinen', 'Lappalainen', 'Laitinen', 'Lehtinen', 'Lehto', 'Lehtonen', 'Leinonen', 'Leppänen',
	'Lindholm', 'Lindqvist', 'Lindroos', 'Luoma', 'Manninen', 'Markkanen', 'Mattila', 'Miettinen', 'Mikkonen', 'Moilanen',
	'Mustonen', 'Mäkelä', 'Mäkinen', 'Määttä', 'Niemi', 'Nieminen', 'Niskanen', 'Nurmi', 'Nyberg', 'Ojala',
	'Oksanen', 'Pajunen', 'Partanen', 'Pelkonen', 'Peltola', 'Peltonen', 'Pesonen', 'Pietilä', 'Piirainen', 'Pitkänen',
	'Pulkkinen', 'Puustinen', 'Rantanen', 'Rautio', 'Repo', 'Riihimäki', 'Rinne', 'Saarinen', 'Salminen', 'Salo',
	'Salonen', 'Savolainen', 'Seppälä', 'Sirola', 'Sjöberg', 'Suominen', 'Suonpää', 'Takala', 'Tanskanen', 'Tervo',
	'Tiainen', 'Toivonen', 'Tuominen', 'Turunen', 'Tuovinen', 'Ukkonen', 'Vainio', 'Valtonen', 'Vartiainen', 'Väisänen',
	'Vesterinen', 'Viitala', 'Virta', 'Virtanen', 'Vuorinen', 'Wahlroos', 'Ylönen', 'Ylinen', 'Österberg', 'Öhman',
];

export const MUNICIPALITIES = [
	'Akaa', 'Alavus', 'Asikkala', 'Askola', 'Aura', 'Enontekiö', 'Eura', 'Eurajoki', 'Evijärvi', 'Forssa',
	'Haapajärvi', 'Haapavesi', 'Hailuoto', 'Halsua', 'Hamina', 'Hankasalmi', 'Hanko', 'Harjavalta', 'Hartola', 'Hattula',
	'Hausjärvi', 'Heinola', 'Heinävesi', 'Hirvensalmi', 'Hollola', 'Huittinen', 'Humppila', 'Hyrynsalmi', 'Hyvinkää', 'Hämeenkyrö',
	'Hämeenlinna', 'Ii', 'Iisalmi', 'Iitti', 'Ikaalinen', 'Ilmajoki', 'Ilomantsi', 'Imatra', 'Inari', 'Inkoo',
	'Isojoki', 'Isokyrö', 'Janakkala', 'Joensuu', 'Jokioinen', 'Joroinen', 'Joutsa', 'Juuka', 'Juupajoki', 'Juva',
	'Jyväskylä', 'Jämijärvi', 'Jämsä', 'Järvenpää', 'Kaarina', 'Kaavi', 'Kajaani', 'Kalajoki', 'Kangasala', 'Kangasniemi',
	'Kankaanpää', 'Kannonkoski', 'Kannus', 'Karijoki', 'Karkkila', 'Karstula', 'Karvia', 'Kaskinen', 'Kauhajoki', 'Kauhava',
	'Kauniainen', 'Kaustinen', 'Keitele', 'Kemi', 'Kemijärvi', 'Keminmaa', 'Kempele', 'Kerava', 'Keuruu', 'Kihniö',
	'Kinnula', 'Kirkkonummi', 'Kitee', 'Kittilä', 'Kiuruvesi', 'Kivijärvi', 'Kokemäki', 'Kokkola', 'Kolari', 'Konnevesi',
	'Kontiolahti', 'Korsnäs', 'Kotka', 'Kouvola', 'Kristiinankaupunki', 'Kruunupyy', 'Kuhmo', 'Kuhmoinen', 'Kuopio', 'Kuortane',
	'Kurikka', 'Kustavi', 'Kuusamo', 'Kyyjärvi', 'Kärkölä', 'Kärsämäki', 'Lahti', 'Laihia', 'Laitila', 'Lapinjärvi',
	'Lapinlahti', 'Lappajärvi', 'Lappeenranta', 'Lapua', 'Laukaa', 'Lemi', 'Lempäälä', 'Leppävirta', 'Lestijärvi', 'Lieksa',
	'Lieto', 'Liminka', 'Liperi', 'Lohja', 'Loimaa', 'Loppi', 'Loviisa', 'Luhanka', 'Lumijoki', 'Luumäki',
	'Mikkeli', 'Muhos', 'Multia', 'Muonio', 'Muurame', 'Mynämäki', 'Myrskylä', 'Mäntsälä', 'Mänttä-Vilppula', 'Naantali',
	'Nakkila', 'Nivala', 'Nokia', 'Nousiainen', 'Nurmes', 'Nurmijärvi', 'Närpiö', 'Orimattila', 'Oripää', 'Orivesi',
	'Oulainen', 'Oulu', 'Outokumpu', 'Padasjoki', 'Paimio', 'Paltamo', 'Parainen', 'Parikkala', 'Parkano', 'Pedersöre',
	'Pelkosenniemi', 'Pello', 'Perho', 'Pertunmaa', 'Petäjävesi', 'Pieksämäki', 'Pielavesi', 'Pietarsaari', 'Pihtipudas', 'Pirkkala',
	'Polvijärvi', 'Pomarkku', 'Pori', 'Pornainen', 'Porvoo', 'Posio', 'Pudasjärvi', 'Pukkila', 'Punkalaidun', 'Puolanka',
	'Puumala', 'Pyhtää', 'Pyhäjoki', 'Pyhäjärvi', 'Pyhäntä', 'Pyhäranta', 'Pälkäne', 'Pöytyä', 'Raahe', 'Raasepori',
	'Raisio', 'Rantasalmi', 'Ranua', 'Rauma', 'Rautalampi', 'Rautavaara', 'Rautjärvi', 'Reisjärvi', 'Riihimäki', 'Ristijärvi',
	'Rovaniemi', 'Ruokolahti', 'Ruovesi', 'Rusko', 'Rääkkylä', 'Saarijärvi', 'Salla', 'Salo', 'Sastamala', 'Sauvo',
	'Savitaipale', 'Savonlinna', 'Savukoski', 'Seinäjoki', 'Sievi', 'Siikainen', 'Siikajoki', 'Siikalatva', 'Siilinjärvi', 'Simo',
	'Sipoo', 'Siuntio', 'Sodankylä', 'Soini', 'Somero', 'Sonkajärvi', 'Sotkamo', 'Sulkava', 'Suomussalmi', 'Suonenjoki',
	'Sysmä', 'Säkylä', 'Taipalsaari', 'Taivalkoski', 'Taivassalo', 'Tammela', 'Tampere', 'Tervo', 'Tervola', 'Teuva',
	'Tohmajärvi', 'Toholampi', 'Toivakka', 'Tornio', 'Turku', 'Tuusniemi', 'Tuusula', 'Tyrnävä', 'Ulvila', 'Urjala',
	'Utajärvi', 'Utsjoki', 'Uurainen', 'Uusikaarlepyy', 'Uusikaupunki', 'Vaala', 'Vaasa', 'Valkeakoski', 'Vantaa', 'Varkaus',
	'Vehmaa', 'Vesanto', 'Vesilahti', 'Veteli', 'Vieremä', 'Vihti', 'Viitasaari', 'Vimpeli', 'Virolahti', 'Virrat',
	'Vöyri', 'Ylitornio', 'Ylivieska', 'Ylöjärvi', 'Ypäjä', 'Ähtäri', 'Äänekoski',
];

export const STREET_STEMS = [
	'Ahven', 'Haapa', 'Harju', 'Haukka', 'Heinä', 'Helmi', 'Honka', 'Huvila', 'Ilves', 'Jalava',
	'Joutsen', 'Kaislikko', 'Kallio', 'Kangas', 'Kaski', 'Kataja', 'Kauris', 'Kello', 'Kielo', 'Kirkko',
	'Koivu', 'Koski', 'Kukka', 'Kuusi', 'Lahti', 'Laituri', 'Lehmus', 'Lehto', 'Leppä', 'Liito',
	'Lintu', 'Lumme', 'Mansikka', 'Marja', 'Mesi', 'Metsä', 'Mylly', 'Mänty', 'Niitty', 'Näsi',
	'Orava', 'Paju', 'Pelto', 'Pihlaja', 'Puisto', 'Pursi', 'Rasti', 'Rinne', 'Ruusu', 'Saari',
	'Salmi', 'Sammal', 'Satama', 'Savi', 'Sepän', 'Sirkka', 'Suvi', 'Tammi', 'Tapio', 'Tervas',
	'Tuuli', 'Tähti', 'Uitto', 'Vaahtera', 'Vasara', 'Veräjä', 'Virta', 'Vuori', 'Väinä', 'Ylä',
];

export const STREET_TYPES = [
	'tie', 'katu', 'kuja', 'polku', 'väylä', 'rinne', 'tanhua', 'kaari', 'ranta', 'mäki', 'piha', 'raitti',
];

export const COMPANY_PREFIXES = [
	'Aalto', 'Arktis', 'Etelä', 'Helmi', 'Hiisi', 'Itä', 'Järvi', 'Kaleva', 'Kallio', 'Karhu',
	'Keski', 'Kivi', 'Kotka', 'Kuura', 'Lappi', 'Lumi', 'Länsi', 'Meri', 'Metsä', 'Pohjois',
	'Polar', 'Revon', 'Sampo', 'Satama', 'Sisu', 'Suvi', 'Tapio', 'Terä', 'Tuuli', 'Ukko',
	'Valo', 'Vesi', 'Vuori', 'Väinö', 'Ylä', 'Ahti', 'Ilma', 'Kide', 'Otava', 'Pihka',
];

export const COMPANY_STEMS = [
	'energia', 'tekniikka', 'rakennus', 'palvelu', 'kiinteistöt', 'kuljetus', 'konsultointi', 'logistiikka', 'sähkö', 'voima',
	'tukku', 'kauppa', 'puu', 'metalli', 'data', 'media', 'koneistus', 'asennus', 'huolto', 'mittaus',
	'verkko', 'lämpö', 'automaatio', 'projekti', 'invest', 'rahoitus', 'talo', 'maa', 'kone', 'paja',
	'laite', 'tuote', 'tila', 'teollisuus', 'insinöörit', 'design', 'systeemit', 'valmistus', 'kiinteistö', 'kehitys',
];

/** Legal-form words that mark a party value as a company. */
export const COMPANY_FORMS = ['Oyj', 'Oy', 'Ab', 'Abp', 'Ky', 'Ay', 'Ry', 'Tmi', 'Osk', 'Ltd', 'Inc', 'GmbH', 'AS'];
