// IsuSurvivor — Bridge zwischen DayZ-Server und Agent-Daemon. Protokoll v0.2.
//
// Mailbox-Protokoll:
//   Daemon schreibt  $profile:IsuSurvivor/commands.json  (nur wenn Datei nicht existiert)
//   Mod liest + loescht die Datei im naechsten Tick und fuehrt die Befehle aus
//   Mod schreibt    $profile:IsuSurvivor/state.json      einmal pro Tick (1 s)
//
// Alle Expansion-/Vanilla-APIs gegen Quellcode verifiziert (siehe reference/):
//   Spawn:     eAICommandManagerImpl.SpawnAIEx (CreateObject + ExpansionHumanLoadout.Apply)
//   Bewegung:  eAIGroup.ClearWaypoints/AddWaypoint/SetWaypointBehaviour
//   Aufnahme:  eAIBase.eAI_TakeItemToInventory / eAI_TakeItemToHands
//   Essen:     PlayerBase.Consume(item, amount, EConsumeType.ITEM_SINGLE_TIME)
//              -> Magen; Verdauung via StomachMdfr (laeuft im eAI-ModifiersManager)
//   Kampf:     eAITargetInformation.GetTargetInformation(entity).InsertAI(ai)

class IsuBridge
{
	// Muss zur Konstante in IsuVoice/IsuVoiceReceiver.c passen ("ISUV")
	static const int RPC_PLAY_VOICE = 0x49535556;

	// Muss zu ISU_RPC_NAMETAG in IsuVoice/IsuVoiceReceiver.c passen ("ISUT")
	static const int RPC_NAMETAG = 0x49535554;

	// Gedanken-HUD: aktuelle Absicht eines Agenten an die Clients ("ISUN")
	static const int RPC_INTENT = 0x4953554E;

	// Comic-Sprechblase: gesagter Text eines Agenten an die Clients ("ISUO")
	static const int RPC_SAY = 0x4953554F;

	// Squad-HUD: Agenten-Position an die Clients ("ISUP"), auch fuer Agenten
	// ausserhalb der Netzwerk-Bubble (~1 km), deren Objekt der Client nicht
	// kennt. Muss zu ISU_RPC_AGENTPOS in IsuVoice/IsuVoiceReceiver.c passen.
	// Param3<int, int, vector> (low, high, Position), ungarantiert.
	static const int RPC_AGENTPOS = 0x49535550;

	// Arena: eine Bridge-Instanz pro Agent (Id = Dateisuffix)
	private static ref map<string, ref IsuBridge> s_Instances = new map<string, ref IsuBridge>();
	private static string s_SgcSession;

	private static string SgcSession()
	{
		if (s_SgcSession != "")
			return s_SgcSession;
		int year;
		int month;
		int day;
		int hour;
		int minute;
		int second;
		GetYearMonthDayUTC(year, month, day);
		GetHourMinuteSecondUTC(hour, minute, second);
		int firstRandom = Math.RandomInt(1, 2000000000);
		int secondRandom = Math.RandomInt(1, 2000000000);
		s_SgcSession = year.ToString() + "-" + month.ToString() + "-" + day.ToString() + "-" + hour.ToString();
		s_SgcSession += "-" + minute.ToString() + "-" + second.ToString();
		s_SgcSession += "-" + firstRandom.ToString() + "-" + secondRandom.ToString();
		return s_SgcSession;
	}
	private static ref array<IsuBridge> s_SgcBridgeSchedule = new array<IsuBridge>();
	private static int s_SgcScheduleCursor;
	private static float s_SgcNextSlotJoin;
	private static float s_SgcNextDueTick;
	private float m_SgcNextBridgeTick;

	private string m_Id;
	private string m_Faction;
	private string m_Dir;
	private string m_StateFile;
	private string m_CmdFile;

	private eAIBase m_Npc;

	private int m_Seq;
	private int m_ChatSeq;
	private eAIBase m_SgcNearbyBody;
	private eAIBase m_SgcLodBody;
	private ref SgcLodSlot m_SgcLodSlot;
	private ref array<ref IsuEntityInfo> m_SgcNearbyCache;
	private float m_SgcNearbyAt;
	private vector m_SgcNearbyPosition;
	private float m_SgcNearbyHealth;
	private string m_SgcNearbyCommand;
	private string m_SgcNearbyCommandStatus;
	private string m_SgcNearbySideCommand;
	private string m_SgcNearbySideCommandStatus;
	private bool m_Started;

	private ref array<ref IsuChatMsg> m_Chat;
	private ref array<string> m_Errors;

	// Zustand des aktuellen Befehls
	private string m_CmdId;
	private string m_CmdAction;
	private bool m_SgcPreciseMove;
#ifdef BS_BaseBuilding
	private bool m_SgcFloorWalk;
	private BSBB_Base m_SgcWalkFloor;
#endif
	private string m_SgcHandoffTargetSlot;
	private float m_SgcHandoffDeadline;
	private string m_CmdStatus;
	private string m_CmdDetail;
	private string m_SgcBuildReceiptId;
	private ref array<ref IsuBuildMaterialUse> m_SgcBuildMaterialsUsed;
	private ref IsuBuildPose m_SgcBuildPose;
	private vector m_MoveTarget;
	private float m_CmdStartTime;
	private bool m_SgcPlacementAttempted;
	private bool m_SgcFlagPlacementAttempted;
	private bool m_SgcPlacingTerritory;
	private vector m_SgcPlacementPosition;
	private ConstructionPart m_SgcBuildingFencePart;
	private ItemBase m_SgcPlacementKit;
	private bool m_SgcRestoreAttempted;
	private float m_LastProgressTime;
	private float m_BestDist;
	private ItemBase m_PickupItem;
	private bool m_PickupWalking;
	private float m_PickupDeadline;
	private bool m_SgcKeepPrimary;
	private string m_PickupFilter;        // pickup: Filter merken fuer Neu-Suche
	private EntityAI m_ClaimedItem;       // pickup: von DIESEM Bot beansprucht
	private EntityAI m_EngageTarget;
	private EntityAI m_CorpseTarget;
	private string m_StoreFilter;   // store_container: optionaler Item-Classname-Filter
	private AnimalBase m_HarvestTarget;
	private AnimalBase m_HuntTarget;      // hunt: lebendes Beutetier (Pirsch)
	private float m_HuntKillRange;        // hunt: Distanz, ab der Schuss/Schlag sitzt
	// Kleidungs-Kennwerte (heatIsolation/Cargo/Slot) aus der Item-Config,
	// einmal pro Classname gecacht - der State laeuft mit 1 Hz.
	private static ref map<string, float> s_WarmthCache = new map<string, float>();
	private static ref map<string, int> s_CargoCache = new map<string, int>();
	private static ref map<string, string> s_SlotCache = new map<string, string>();
	private int m_FactionCheckTicks;
	private bool m_Slinged;            // sling: Waffe geschultert -> Sprinttempo
	private string m_NpcName;
	private string m_Intent;        // letzte vom Gehirn gesetzte Absicht (Gedanken-HUD)
	// Loot-Claims aller Bridge-Instanzen: verhindert, dass mehrere Bots
	// dasselbe Bodenitem anlaufen (das "Tanzen umeinander").
	private static ref map<EntityAI, IsuBridge> s_PickupClaims = new map<EntityAI, IsuBridge>();
	private bool m_Following;
	private bool m_TriedUnstick;
	private ItemBase m_WearPendingItem;   // wear: Anziehen nach Slot-Tausch
	private string m_WearGroundList = ""; // wear: Classnames, die beim Tausch am Boden landeten
	private int m_WearPendingTries;
	private string m_WearDiag;            // wear: Slot-Diagnose fuer Fehler
	private ItemBase m_EquipPendingItem;  // equip_best: Waffe-in-Hand-Retry über Ticks
	private int m_EquipPendingTries;
	// Classname des Equip-Ziels: Expansions eAI_TakeItemToHandsImpl KLONT das
	// Item in die Hand (Expansion_CloneItemToLocation -> ObjectDelete(src)),
	// der Zeiger oben wird dadurch null - der Retry findet den Klon per Typ.
	private string m_EquipPendingType;
	// Blutungs-Reflex (Selbstverband ohne Gehirn-Zug, siehe AutoBandageReflex)
	private int m_BleedTicks;            // Ticks in Folge mit aktiver Blutung
	private int m_LastAutoBandageMs;     // GetGame().GetTime() des letzten Reflex-Verbands
	private int m_AutoBandages;          // Zähler Reflex-Verbände (State: auto_bandages)
	// engage: eigene Startzeit (m_CmdStartTime setzt StartWalk bei jedem
	// Nachziehen neu), Nahkampf-Lock (text "melee") und Eskalationsgrund
	private float m_EngageStartTime;
	private bool m_EngageMelee;
	private string m_EngageEscalated;
	private int m_EngageShotsStart;      // Schusszaehler beim engage-Start
	// equip_melee_lock (engage mode="melee"): Nahkampf-Lock schon beim Ziehen
	// setzen - ohne Ziel griff Expansion in den 1-2 s bis zum engage-Befehl
	// sonst sofort wieder zur Schusswaffe. Der engage-Dispatch loest den Lock
	// und CmdEngage setzt ihn im selben Tick neu (kein FSM-Schritt dazwischen).
	private bool m_EquipMeleeLock;
	// EnsureHandsFree: abgelegtes Hand-Item (Meldung im equip-Ergebnis) bzw.
	// Typ der Feuerwaffe, die nicht verstaut werden konnte (nie abwerfen)
	private string m_LastHandDrop;
	private string m_HandsBlockedType;
	// drop: asynchrone Erfolgspruefung ueber bis zu 3 Ticks
	private ItemBase m_DropPendingItem;
	private string m_DropPendingType;
	private int m_DropPendingCount;      // Anzahl dieses Typs im Inventar VOR dem Drop
	private int m_DropPendingTries;
	// regroup: Ziel (Spieler ODER Kamerad) wird alle 5 s nachgefuehrt
	private PlayerBase m_RegroupTarget;
	private string m_RegroupTargetName;
	private float m_RegroupStart;
	private float m_LastRegroupRetarget;
	// Neben-Befehl (say/intent/ping waehrend ein Hauptbefehl laeuft)
	private string m_SideCmdId;
	private string m_SideCmdAction;
	private string m_SideCmdStatus;
	private string m_SideCmdDetail;

	static IsuBridge GetInstance(string id = "viktor")
	{
		IsuBridge instance;
		if (s_Instances.Find(id, instance))
			return instance;

		instance = new IsuBridge();
		s_Instances.Insert(id, instance);
		instance.Start(id);
		return instance;
	}

	// Neue Slots automatisch erkennen: jede commands_<id>.json erzeugt eine Instanz
	static void TickDiscovery()
	{
		string fileName;
		FileAttr attr;
		FindFileHandle handle = FindFile("$profile:IsuSurvivor/commands_*.json", fileName, attr, FindFileFlags.ALL);
		if (handle)
		{
			bool more = true;
			while (more && fileName != "")
			{
				// commands_<id>.json -> id
				string id = fileName;
				id.Replace("commands_", "");
				id.Replace(".json", "");
				if (id != "")
					GetInstance(id);
				more = FindNextFile(handle, fileName, attr);
			}
			CloseFindFile(handle);
		}
	}

	// Chat an alle Agenten verteilen (Spieler-Nachrichten); Agenten-eigene
	// Aussagen werden in CmdSay direkt mit Reichweite zugestellt
	static void OnChatAll(int channel, string sender, string text)
	{
		// Stammt die Nachricht von einem unserer Agenten? Dann nicht doppeln.
		foreach (string instId, IsuBridge inst : s_Instances)
		{
			if (inst.m_NpcName == sender)
				return;
		}

		// Spieler-Chat erreicht ALLE Agenten, egal wie weit weg ("Funkgeraet").
		// Die 60-m-Realismus-Grenze gilt nur fuer Agent-zu-Agent-Gespraeche
		// (DeliverAgentChat) - sonst verliert man weggelaufene NPCs komplett.
		foreach (string id2, IsuBridge inst2 : s_Instances)
		{
			inst2.OnChat(channel, sender, text);
		}
	}

	void Start(string id)
	{
		if (m_Started)
			return;
		m_Started = true;

		m_Id = id;
		m_Faction = "civilian";

		m_Dir = "$profile:IsuSurvivor";
		m_StateFile = m_Dir + "/state_" + id + ".json";
		m_CmdFile = m_Dir + "/commands_" + id + ".json";

		if (!FileExist(m_Dir))
			MakeDirectory(m_Dir);

		m_Chat = new array<ref IsuChatMsg>();
		m_Errors = new array<string>();
		m_CmdStatus = "idle";
		m_CmdId = "";
		m_CmdAction = "";
		m_CmdDetail = "";
		m_Following = false;
		m_Intent = "";
		m_SideCmdId = "";
		m_SideCmdAction = "";
		m_SideCmdStatus = "";
		m_SideCmdDetail = "";

		// Default-Anzeigename aus der Id ("viktor" -> "Viktor")
		m_NpcName = id;
		if (m_NpcName.Length() > 0)
		{
			string first = m_NpcName.Get(0);
			first.ToUpper();
			m_NpcName = first + m_NpcName.Substring(1, m_NpcName.Length() - 1);
		}

		if (SgcPerformance.StaggerBridgeTicks())
		{
			float now = GetGame().GetTickTime();
			m_SgcNextBridgeTick = Math.Max(now, s_SgcNextSlotJoin);
			s_SgcNextSlotJoin = m_SgcNextBridgeTick + 0.033;
			if (s_SgcBridgeSchedule.Count() == 0 || m_SgcNextBridgeTick < s_SgcNextDueTick)
				s_SgcNextDueTick = m_SgcNextBridgeTick;
			s_SgcBridgeSchedule.Insert(this);
		}
		else
		{
			GetGame().GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(Tick, 1000, true);
		}

		Print("[IsuSurvivor] bridge v0.14-sessionfix slot '" + id + "' started");
	}

	static void SgcRunBridgeSchedule()
	{
		int slotCount = s_SgcBridgeSchedule.Count();
		float now = GetGame().GetTickTime();
		if (slotCount == 0 || now < s_SgcNextDueTick)
			return;

		int completed = 0;
		float nextDue = now + 1.0;

		for (int visited = 0; visited < slotCount; visited++)
		{
			IsuBridge slot = s_SgcBridgeSchedule[s_SgcScheduleCursor];
			s_SgcScheduleCursor++;
			if (s_SgcScheduleCursor == slotCount)
				s_SgcScheduleCursor = 0;

			if (slot.m_SgcNextBridgeTick <= now)
			{
				// Keep phases under normal load and skip missed intervals after a stall.
				slot.m_SgcNextBridgeTick = Math.Max(slot.m_SgcNextBridgeTick + 1.0, now + 0.6);
				slot.Tick();
				completed++;
				if (completed >= 2 || GetGame().GetTickTime() - now >= 0.004)
					return;
			}
			nextDue = Math.Min(nextDue, slot.m_SgcNextBridgeTick);
		}

		s_SgcNextDueTick = nextDue;
	}

	void Tick()
	{
		float started = SgcPerformance.Begin();
		ReadCommands();
		ReadIntent();
		AutoFollowDriver();
		m_FactionCheckTicks++;
		if (m_FactionCheckTicks >= 5)
		{
			m_FactionCheckTicks = 0;
			EnforceFaction();
		}
		UpdateRunningCommand();
		SgcUpdateRagRecipe();
		AutoBandageReflex();
		SgcRecoverBelowGround();
		SgcCheckpointWorldSurvivor();
		SgcPerformance.EndPhase(SgcPerformance.UPDATE, started);
		WriteState();
		SgcPerformance.EndPhase(SgcPerformance.BRIDGE_TICK, started);
	}

	// Blutungs-Reflex (modellunabhängig, 1 Hz): blutet der Survivor zwei
	// Ticks in Folge und trägt Verbandsmaterial, verbindet er sich SELBST -
	// wie ein Spieler, der sofort die Bandage zieht. Vorher hing das an einem
	// Gehirn-Zug, der bei laufendem explore_step erst nach 60-90 s kam
	// (Viktor 08.09. 20:54). Der Zwei-Tick-Vorlauf lässt einen gerade
	// laufenden bandage()/treat_other-Befehl zuerst zum Zug kommen (kein
	// Doppelverbrauch); zwischen zwei Reflex-Verbänden liegen mindestens
	// 4 s (eine Quelle pro Verband, wie Vanilla ApplyBandage). run_agent
	// sieht den Verbrauch über state.npc.auto_bandages.
	private void AutoBandageReflex()
	{
		if (!m_Npc || !m_Npc.IsAlive() || m_Npc.IsUnconscious() || !m_Npc.IsBleeding() || !m_Npc.GetBleedingManagerServer())
		{
			m_BleedTicks = 0;
			return;
		}
		m_BleedTicks++;
		if (m_BleedTicks < 2)
			return;
		int nowMs = GetGame().GetTime();
		if (nowMs - m_LastAutoBandageMs < 4000)
			return;
		ItemBase med = FindDressing();
		if (!med)
			return;
		string medType = med.GetType();
		ApplyDressing(m_Npc, med);
		m_LastAutoBandageMs = nowMs;
		m_AutoBandages++;
		Print("[IsuSurvivor] " + m_NpcName + ": Blutungs-Reflex - selbst verbunden (" + medType + ")");
	}

	// Verbandsmaterial im eigenen Inventar (nicht ruiniert, Vorrat > 0):
	// BandageDressing vor Rag, wie bandage() in dayz_mcp wählt.
	private ItemBase FindDressing()
	{
		ItemBase rag = null;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			ItemBase it = ItemBase.Cast(ent);
			if (!it || it.IsRuined())
				continue;
			if (it.HasQuantity() && it.GetQuantity() <= 0)
				continue;
			if (it.GetType() == "BandageDressing")
				return it;
			if (it.GetType() == "Rag" && !rag)
				rag = it;
		}
		return rag;
	}

	// Wie Vanilla ApplyBandage: stärkste Blutungsquelle schliessen, 1 Einheit
	// verbrauchen (Rag-Stack) bzw. Item löschen. Gemeinsamer Pfad für
	// treat_other (Kamerad oder Selbst per Befehl) und den Blutungs-Reflex.
	private void ApplyDressing(PlayerBase patient, ItemBase med)
	{
		if (patient.GetBleedingManagerServer())
			patient.GetBleedingManagerServer().RemoveMostSignificantBleedingSourceEx(med);
		if (med.HasQuantity())
			med.AddQuantity(-1, true);
		else
			med.Delete();
	}

	// Gedanken-HUD: aktuelle Absicht aus intent_<id>.txt lesen (vom MCP-Tool
	// intent() gesetzt). Die Datei wird NICHT geloescht - die Absicht bleibt
	// gueltig bis zur naechsten Setzung. Muster wie TickArenaStatus.
	// Auch eine LEERE Datei gilt (24.10.2026): run_agent leert sie beim Start,
	// frueher blieb dann die Absicht aus einer 8 Tage alten Session stehen.
	// Fehlt die Datei gerade (fh == 0), bleibt der alte Wert.
	private void ReadIntent()
	{
		FileHandle fh = OpenFile("$profile:IsuSurvivor/intent_" + m_Id + ".txt", FileMode.READ);
		if (fh == 0)
			return;
		string line;
		FGets(fh, line);
		CloseFile(fh);
		line = line.Trim();
		m_Intent = line;
	}

	// Fraktions-Watchdog: Expansions Spiel-Interaktion "Entlassen" wirft den
	// Agenten aus der Spielergruppe und steckt ihn in eine NEUE Gruppe mit
	// Expansion-Default-Fraktion - die kann feindlich sein (Igor fing nach
	// dem Entlassen an, wild zu ballern; 2026-06-12). Deshalb wird die
	// Soll-Fraktion (m_Faction, vom Spawn) alle 5 s erzwungen, sobald der
	// Agent nicht mehr in einer von einem Menschen gefuehrten Gruppe ist.
	private void EnforceFaction()
	{
		if (!m_Npc || !m_Npc.IsAlive())
			return;

		eAIGroup group = m_Npc.GetGroup();
		if (!group)
			return;

		// Menschlich gefuehrte Gruppe (follow aktiv): Fraktion ist Sache des
		// Spielers, nichts anfassen
		PlayerBase leader = PlayerBase.Cast(group.GetLeader());
		if (leader && leader.GetIdentity())
			return;

		// Kein menschlicher Leader mehr: ein Spiel-seitiges "Entlassen" hat
		// das Folgen beendet, ohne dass unser stop_follow lief - Flag syncen
		if (m_Following && !m_Npc.IsInTransport())
			m_Following = false;

		eAIFaction want = CreateFactionByName(m_Faction);
		eAIFaction current = group.GetFaction();
		if (current && current.Type() == want.Type())
			return;

		group.SetFaction(want);
		Print("[IsuSurvivor] Fraktions-Watchdog: Gruppe von '" + m_NpcName + "' zurueck auf '" + m_Faction + "'");
	}

	// Fahrzeug-Regel Teil 1: Sitzt der Agent in einem Fahrzeug mit menschlichem
	// Fahrer, tritt er automatisch dessen Gruppe bei. Damit greift die native
	// eAI-Logik "Mitfahrer bleiben sitzen, solange der Leader im Fahrzeug ist".
	private void AutoFollowDriver()
	{
		if (!m_Npc || !m_Npc.IsAlive())
			return;

		if (!m_Npc.IsInTransport())
		{
			// Ausstiegs-Freigabe zuruecknehmen, sobald er draussen ist
			IsuAgentRegistry.SetVehicleExit(m_Npc, false);
			return;
		}

		if (m_Following)
			return;

		Transport transport = Transport.Cast(m_Npc.GetParent());
		if (!transport)
			return;

		for (int i = 0; i < transport.CrewSize(); i++)
		{
			PlayerBase crew = PlayerBase.Cast(transport.CrewMember(i));
			if (!crew || crew == m_Npc || !crew.GetIdentity())
				continue;

			eAIGroup group = eAIGroup.GetGroupByLeader(crew);
			if (!group)
				continue;

			m_Npc.SetGroup(group);
			m_Following = true;
			Print("[IsuSurvivor] Fahrzeug erkannt - folge Fahrer " + crew.GetIdentity().GetName());
			return;
		}
	}

	// ------------------------------------------------------------------ Chat

	void OnChat(int channel, string sender, string text)
	{
		m_ChatSeq++;

		IsuChatMsg msg = new IsuChatMsg();
		msg.id = m_ChatSeq;
		msg.channel = channel;
		msg.sender = sender;
		msg.text = text;
		msg.uptime = GetGame().GetTickTime();

		m_Chat.Insert(msg);
		while (m_Chat.Count() > 30)
			m_Chat.RemoveOrdered(0);
	}

	// -------------------------------------------------------------- Commands

	private void ReadCommands()
	{
		if (!FileExist(m_CmdFile))
			return;

		IsuCommandFile cmdFile = new IsuCommandFile();
		JsonFileLoader<IsuCommandFile>.JsonLoadFile(m_CmdFile, cmdFile);
		DeleteFile(m_CmdFile);

		if (!cmdFile || !cmdFile.commands)
		{
			LogError("commands.json unlesbar oder leer");
			return;
		}

		foreach (IsuCommand cmd : cmdFile.commands)
		{
			if (cmd && cmd.sgc_session != "" && cmd.sgc_session != SgcSession())
			{
				LogError("Discarded command from an earlier SGC session: " + cmd.id);
				continue;
			}
			Dispatch(cmd);
		}
	}

#ifdef EXPANSIONMODMARKET
	private void SgcMarketProbe(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		if (!SgcWorldSlot() || cmd.text == "")
		{
			m_CmdDetail = "Market probe requires a world survivor and an item class";
			return;
		}

		ExpansionMarketModule market = ExpansionMarketModule.GetInstance();
		string itemClass = cmd.text;
		itemClass.ToLower();
		ExpansionMarketItem item = ExpansionMarketCategory.GetGlobalItem(itemClass, false);
		if (!market || !item)
		{
			m_CmdDetail = "Item is absent from the live Expansion market";
			return;
		}
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		vector pos = m_Npc.GetPosition();
		GetGame().GetObjectsAtPosition3D(pos, 5.0, objects, cargos);
		foreach (Object object : objects)
		{
			ExpansionTraderObjectBase trader = ExpansionMarketModule.GetTraderFromObject(object, false);
			if (!trader || !trader.GetTraderMarket() || !trader.GetTraderZone() || vector.Distance(pos, object.GetPosition()) > 5.0)
				continue;
			ExpansionMarketTrader settings = trader.GetTraderMarket();
			int stock = trader.GetTraderZone().GetStock(itemClass);
			array<int> denominations;
			int funds = market.GetPlayerWorth(m_Npc, denominations, settings);
			string sale = "unavailable";
			if (settings.CanSellItem(itemClass))
			{
				ExpansionMarketSell quote = new ExpansionMarketSell();
				quote.Trader = trader;
				quote.Item = item;
				ExpansionMarketPlayerInventory inventory = new ExpansionMarketPlayerInventory(m_Npc);
				ExpansionMarketResult result;
				string failedClass;
				int saleStock = stock;
				if (item.IsStaticStock())
					saleStock = 1;
				if (market.FindSellPrice(m_Npc, inventory.m_Inventory, saleStock, 1, quote, true, result, failedClass) && result == ExpansionMarketResult.Success)
					sale = quote.Price.ToString();
			}
			m_CmdStatus = "done";
			m_CmdDetail = "Live trader funds=" + funds.ToString() + ", stock=" + stock.ToString() + ", sell_quote=" + sale;
			return;
		}
		m_CmdDetail = "No live Expansion trader is within 5 m";
	}
#endif

	private void Dispatch(IsuCommand cmd)
	{
		if (!cmd || cmd.id == "")
		{
			LogError("Befehl ohne id ignoriert");
			return;
		}

		// Sofort-Aktionen (say/intent/ping/bubble/say_voice) verdraengen keinen laufenden Befehl
		// mehr: 35 Verdraengungen in der Session vom 24.10.2026, meist Reise-
		// Segmente und Pickups (der Reise-Thread wartete danach bis 60 s auf eine
		// cmd-id, die nie fertig wurde). Ergebnis steht in state.side_command.
		if (m_CmdStatus == "running" && IsSideAction(cmd.action))
		{
			DispatchSide(cmd);
			return;
		}

		if (m_CmdStatus == "running")
			LogError("Befehl " + m_CmdId + " durch " + cmd.id + " verdraengt");

		m_CmdId = cmd.id;
		m_CmdAction = cmd.action;
		m_SgcBuildReceiptId = "";
		m_SgcBuildMaterialsUsed = null;
		m_SgcBuildPose = null;
		m_SgcPreciseMove = false;
#ifdef BS_BaseBuilding
		m_SgcFloorWalk = false;
		m_SgcWalkFloor = null;
#endif
		m_SgcHandoffTargetSlot = "";
		m_CmdDetail = "";
		ReleaseClaim();
		m_PickupItem = null;
		m_PickupWalking = false;
		m_PickupFilter = "";
		// Nahkampf-Lock eines verdraengten engage loesen, bevor das Ziel faellt
		ReleaseMeleeLock();
		m_EngageEscalated = "";
		m_EngageTarget = null;
		m_CorpseTarget = null;
		m_HarvestTarget = null;
		m_HuntTarget = null;
		m_TriedUnstick = false;
		m_WearPendingItem = null;
		m_WearPendingTries = 0;
		m_EquipPendingItem = null;
		m_EquipPendingTries = 0;
		m_EquipPendingType = "";
		m_EquipMeleeLock = false;
		m_StoreFilter = "";
		m_LastHandDrop = "";
		m_HandsBlockedType = "";
		m_DropPendingItem = null;
		m_DropPendingType = "";
		m_DropPendingCount = 0;
		m_DropPendingTries = 0;
		m_RegroupTarget = null;
		m_RegroupTargetName = "";

		switch (cmd.action)
		{
			case "sgc_social_greet":
				SgcSocialGreet(cmd);
				break;
			case "sgc_transfer_clan_material":
				SgcTransferClanMaterial(cmd);
				break;
			case "sgc_unpack_resource_box":
				SgcUnpackResourceBox(cmd);
				break;
			case "sgc_cut_spare_rags":
				SgcCutSpareRags(cmd);
				break;
			case "sgc_harvest_local_logs":
				SgcHarvestTimber(cmd, false);
				break;
			case "sgc_salvage_local_planks":
				SgcHarvestTimber(cmd, true);
				break;
#ifdef EXPANSIONMODMARKET
			case "sgc_market_probe":
				SgcMarketProbe(cmd);
				break;
#endif
			case "sgc_check_spawn":
				SgcCheckSpawn(cmd);
				break;
			case "sgc_assign_world_squad":
				SgcAssignWorldSquad(cmd);
				break;
			case "ping":
				m_CmdStatus = "done";
				break;

			case "intent":
				CmdIntent(cmd);
				break;

			case "spawn":
				CmdSpawn(cmd);
				break;

			case "move_to":
				CmdMoveTo(cmd);
				break;

			case "stop":
				CmdStop();
				break;

			case "despawn":
				CmdDespawn();
				break;

			case "pickup":
			case "sgc_pickup_firearm":
			case "sgc_pickup_ammunition":
			case "sgc_attach_weapon_item":
				CmdPickup(cmd);
				break;
			case "sgc_unload_magazine":
				SgcUnloadMagazine(cmd.text);
				break;

			case "loot_corpse":
				CmdLootContainer(cmd, true);
				break;

			case "harvest":
				CmdHarvest(cmd);
				break;

			case "harvest_crops":
				CmdHarvestCrops();
				break;

			case "hunt":
				CmdHunt(cmd);
				break;

			case "loot_container":
				CmdLootContainer(cmd, false);
				break;

			case "door":
				CmdDoor(cmd);
				break;

			case "eat":
				CmdConsume(false, cmd.text);
				break;

			case "drink":
				CmdConsume(true, cmd.text);
				break;

			case "equip_best":
				CmdEquipBest();
				break;

			case "equip":
				CmdEquip(cmd);
				break;

			case "equip_melee_lock":
				m_EquipMeleeLock = true;
				CmdEquip(cmd);
				break;

			case "wear":
				CmdWear(cmd);
				break;

			case "engage":
				CmdEngage(cmd);
				break;

			case "flee":
				CmdFlee(cmd);
				break;

			case "adopt_nearest":
				CmdAdoptNearest();
				break;

			case "teleport_player":
				CmdTeleportPlayer(cmd);
				break;

			case "spawn_item":
				CmdSpawnItem(cmd);
				break;

			case "spawn_infected":
				CmdSpawnInfected(cmd);
				break;

			case "say":
				CmdSay(cmd);
				break;

			case "bubble":
				CmdBubble(cmd);
				break;

			case "say_voice":
				CmdSayVoice(cmd);
				break;

			case "follow":
				CmdFollow(cmd);
				break;

			case "unfollow":
				CmdUnfollow();
				break;

			case "unstick":
				CmdUnstick();
				break;

			case "vehicle_exit":
				CmdVehicleExit();
				break;

			case "give_item":
				CmdGiveItem(cmd);
				break;

			case "give_wear":
				CmdGiveWear(cmd);
				break;

			case "hand_over":
				CmdHandOver(cmd);
				break;

			case "sling":
				CmdSling();
				break;

			case "unsling":
				CmdUnsling();
				break;

			case "regroup":
				CmdRegroup(cmd);
				break;

			case "drop":
				CmdDrop(cmd);
				break;

			case "store_container":
				CmdStore(cmd);
				break;

			case "drink_well":
				CmdDrinkWell();
				break;

			case "fill_container":
				CmdFillContainer();
				break;

			case "consume_item":
				CmdConsumeItem(cmd);
				break;

			case "take_medicine":
				CmdTakeMedicine(cmd);
				break;

			case "light_fire":
				CmdLightFire();
				break;

			case "cook":
				CmdCook();
				break;

#ifdef BS_BaseBuilding
			case "sgc_realign_bs_east":
				SgcRealignBsEast(cmd);
				break;
			case "sgc_place_bs_hq":
				SgcPlaceBsPiece(cmd, true);
				break;
			case "sgc_place_bs_foundation":
				SgcPlaceBsPiece(cmd, false);
				break;
			case "sgc_place_bs_wall":
			case "sgc_place_bs_planned_wall":
				SgcPlaceBsWall(cmd, "wall");
				break;
			case "sgc_place_bs_window":
				SgcPlaceBsWall(cmd, "window");
				break;
			case "sgc_place_bs_doorway":
			case "sgc_place_bs_planned_doorway":
				SgcPlaceBsWall(cmd, "doorway");
				break;
			case "sgc_place_bs_door":
			case "sgc_place_bs_planned_door":
				SgcPlaceBsWall(cmd, "door");
				break;
			case "sgc_place_bs_planned_roof":
				SgcPlaceBsWall(cmd, "roof");
				break;
			case "sgc_finish_bs_wall":
			case "sgc_finish_bs_planned_wall":
				SgcFinishBsWall(cmd, "wall");
				break;
			case "sgc_finish_bs_window":
				SgcFinishBsWall(cmd, "window");
				break;
			case "sgc_finish_bs_doorway":
			case "sgc_finish_bs_planned_doorway":
				SgcFinishBsWall(cmd, "doorway");
				break;
			case "sgc_finish_bs_planned_roof":
				SgcFinishBsWall(cmd, "roof");
				break;
			case "sgc_open_bs_door":
				SgcOperateBsDoor(cmd, true);
				break;
			case "sgc_close_bs_door":
				SgcOperateBsDoor(cmd, false);
				break;
			case "sgc_finish_bs_floor":
				SgcFinishBsFloor(cmd);
				break;
			case "sgc_stage_bs_floor_supply":
				SgcStageBsSupply(cmd, true, "BSBB_FOUND4_T1", false);
				break;
			case "sgc_stage_bs_foundation_supply":
				SgcStageBsSupply(cmd, false, "BSBB_FOUND4_FR", false);
				break;
			case "sgc_stage_bs_wall_supply":
				SgcStageBsWallSupply(cmd);
				break;
			case "sgc_raid_bs_entry":
				SgcRaidBsEntry(cmd);
				break;
			case "sgc_draw_bs_blueprint":
				SgcDrawBsBlueprint();
				break;
#endif
			case "sgc_saw_planks":
				SgcSawPlanks();
				break;
			case "build_fence_frame":
				CmdBuildFenceFrame(cmd);
				break;
			case "sgc_test_deploy_fence_kit":
				SgcTestDeployKit(cmd, false);
				break;
			case "sgc_test_claim_territory":
				SgcTestDeployKit(cmd, true);
				break;
			case "sgc_test_save_survivor":
				SgcTestSaveSurvivor();
				break;
			case "sgc_test_restore_survivor":
				SgcTestRestoreSurvivor(cmd);
				break;
			case "sgc_restore_survivor":
				SgcRestorePersistentSurvivor(cmd);
				break;

			case "clean_weapon":
				CmdCleanWeapon();
				break;

			case "unpack_ammo":
				CmdUnpackAmmo(cmd);
				break;

			case "reload":
				CmdReload(cmd);
				break;

			case "find_water":
				CmdFindWater(cmd);
				break;

			case "treat_other":
				CmdTreatOther(cmd);
				break;

			default:
				m_CmdStatus = "failed";
				m_CmdDetail = "unbekannte action: " + cmd.action;
				break;
		}

		Print("[IsuSurvivor] cmd " + cmd.id + " (" + cmd.action + ") -> " + m_CmdStatus);
	}

	// Sofort-Aktionen ohne Laufzeit, die einen laufenden Hauptbefehl nicht
	// verdraengen duerfen (Schnittstelle C6: say/intent/ping). bubble und
	// say_voice sind genauso reine RPC-Aktionen ohne Laufzeit - say_voice
	// verdraengte am 24.10. 18:54:37 Viktors Reise-Segment. bridge.wait_status
	// erkennt side_command allein an der cmd_id, die Erweiterung ist also
	// kompatibel.
	private bool IsSideAction(string action)
	{
		if (action == "say")
			return true;
		if (action == "intent")
			return true;
		if (action == "ping")
			return true;
		if (action == "bubble")
			return true;
		if (action == "say_voice")
			return true;
		return false;
	}

	// Neben-Befehl ausfuehren, ohne den Hauptslot (m_CmdId/m_CmdAction/
	// Pending-Zustaende) anzufassen. Die Cmd*-Handler schreiben ihr Ergebnis in
	// m_CmdStatus/m_CmdDetail - deshalb den Hauptstatus sichern, das
	// Neben-Ergebnis nach state.side_command umlenken und zuruecksetzen.
	private void DispatchSide(IsuCommand cmd)
	{
		string mainStatus = m_CmdStatus;
		string mainDetail = m_CmdDetail;

		m_CmdDetail = "";
		if (cmd.action == "say")
		{
			CmdSay(cmd);
		}
		else if (cmd.action == "intent")
		{
			CmdIntent(cmd);
		}
		else if (cmd.action == "bubble")
		{
			CmdBubble(cmd);
		}
		else if (cmd.action == "say_voice")
		{
			CmdSayVoice(cmd);
		}
		else
		{
			m_CmdStatus = "done";
		}

		m_SideCmdId = cmd.id;
		m_SideCmdAction = cmd.action;
		m_SideCmdStatus = m_CmdStatus;
		m_SideCmdDetail = m_CmdDetail;

		m_CmdStatus = mainStatus;
		m_CmdDetail = mainDetail;

		Print("[IsuSurvivor] cmd " + cmd.id + " (" + cmd.action + ", neben " + m_CmdId + ") -> " + m_SideCmdStatus);
	}

	// Absicht direkt per Befehl setzen (Gedanken-HUD). Hauptkanal bleibt
	// intent_<id>.txt: existiert die Datei, liest ReadIntent sie im naechsten
	// Tick wieder ein und ihr Inhalt hat Vorrang.
	private void CmdIntent(IsuCommand cmd)
	{
		string intentText = cmd.text;
		m_Intent = intentText.Trim();
		m_CmdStatus = "done";
		m_CmdDetail = "Absicht gesetzt";
	}

	// Nahkampf-Lock (engage mode="melee") loesen - in JEDEM Ausstieg aus
	// engage: Ende, Tod, Timeout, Eskalation, neuer Befehl, Spieler-Direktbefehl.
	private void ReleaseMeleeLock()
	{
		m_EngageMelee = false;
		if (m_Npc)
			IsuAgentRegistry.SetMeleeLock(m_Npc, false);
	}

	// ------------------------------------------------------- Basis-Kommandos

	private void CmdSpawn(IsuCommand cmd)
	{
		if (m_Npc && m_Npc.IsAlive())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "npc existiert bereits";
			return;
		}

		if ((SgcWorldSlot() || SgcAnchorSlot()) && FileExist(eAIGroup.GetStorageDirectory(SgcPersistenceName()) + eAIGroup.BASENAME))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "A native survivor save already exists; restore or reconcile it before a new spawn";
			return;
		}

		eAIGroup retiredGroup;
		if (SgcWorldSlot() || SgcAnchorSlot())
		{
			if (FileExist(eAIGroup.GetStorageDirectory(SgcPersistenceName())) || FileExist(SgcRestoreAttemptFile()))
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "A native survivor archive or restore marker requires reconciliation before a new spawn";
				return;
			}
			foreach (eAIGroup existingGroup : eAIGroup.s_PersistentGroups)
			{
				if (!existingGroup || existingGroup.m_BaseName != SgcPersistenceName())
					continue;
				if (retiredGroup || !m_Npc || m_Npc.IsAlive() || m_Npc.GetGroup() != existingGroup || existingGroup.Count() != 0)
				{
					m_CmdStatus = "failed";
					m_CmdDetail = "An existing persistent survivor group requires reconciliation before a new spawn";
					return;
				}
				retiredGroup = existingGroup;
			}
			foreach (eAIBase existingBody : eAIBase.eAI_GetAll())
			{
				if (!existingBody)
					continue;
				eAIGroup existingBodyGroup = existingBody.GetGroup();
				if (existingBodyGroup && existingBodyGroup.m_BaseName == SgcPersistenceName() && (existingBody != m_Npc || existingBody.IsAlive() || existingBodyGroup != retiredGroup))
				{
					m_CmdStatus = "failed";
					m_CmdDetail = "An existing survivor body requires reconciliation before a new spawn";
					return;
				}
			}
		}

		vector pos = ResolvePos(cmd);
		if (SgcPersistenceName() != "")
		{
			vector clearPosition;
			if (!SgcSpawnClearance.Find(pos, null, clearPosition))
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "No clear supported spawn within 24 m of " + pos;
				return;
			}
			pos = clearPosition;
			Print("[IsuSurvivor] Checked spawn " + m_Id + " at " + pos);
		}

		if (retiredGroup)
		{
			eAIGroup.s_PersistentGroups.RemoveItem(retiredGroup);
			retiredGroup.m_Persist = false;
		}

		if (cmd.text != "")
			m_NpcName = cmd.text;

		string loadout = cmd.loadout;
		if (loadout == "")
		{
			// Eigenes Default-Loadout: warme Zivilkleidung, kleiner Rucksack,
			// KEINE Zufallswaffen. HumanLoadout.json gab leere/kaputte Waffen
			// ("Geisterwaffen") und nur T-Shirts (Agenten froren).
			loadout = "IsuSurvivorLoadout.json";
		}

		eAIBase ai;
		if (!Class.CastTo(ai, GetGame().CreateObject(eAISurvivor.GetQuasiRandom(), pos)))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "CreateObject lieferte keine eAIBase - laeuft DayZ-Expansion-AI?";
			return;
		}

		ai.SetPosition(pos);
		ExpansionHumanLoadout.Apply(ai, loadout, true);

		// NPC-Waffen vor Ladehemmung schuetzen: alle Waffen im Loadout auf pristine.
		array<EntityAI> spawnItems = new array<EntityAI>();
		ai.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, spawnItems);
		foreach (EntityAI spawnEnt : spawnItems)
		{
			Weapon_Base spawnWpn = Weapon_Base.Cast(spawnEnt);
			if (spawnWpn)
			{
				spawnWpn.SetHealth01("", "Health", 1.0);
				if (spawnWpn.IsJammed())
					spawnWpn.SetJammed(false);
			}
		}

		eAIGroup group = ai.GetGroup();
		if (group)
		{
			// Zivilist: greift Spieler nicht von sich aus an.
			if (cmd.faction != "")
				m_Faction = cmd.faction;
			group.SetFaction(CreateFactionByName(m_Faction));
			group.SetWaypointBehaviour(eAIWaypointBehavior.HALT);
		}

		ai.SetMovementSpeedLimits(2.0, 3.0);

		// Alter (toter) Koerper: Namensschild-Remove SOFORT funken. Register()
		// wirft ihn gleich still aus der Registry - kam das vor dem naechsten
		// 3-s-Nametag-Tick, erfuhr der Client nie davon (HUD-4).
		if (m_Npc && m_Npc != ai)
			SendNametagRemove(m_Npc, m_NpcName);
		ResetBodyState();

		m_Npc = ai;
		IsuAgentRegistry.Register(ai, m_NpcName);
		// Battle-Royale PER AGENT setzen: jeder Spawn traegt seinen eigenen Modus
		// (br==0 = coop). Kein globaler Schalter -> keine Cross-Contamination,
		// kein Server-Neustart zum Umschalten noetig.
		IsuAgentRegistry.SetBrMode(ai, cmd.br == "1");
		SgcApplySocial(cmd);
		if (SgcPersistenceName() != "" && group && group.Count() == 1 && group.GetLeader() == ai && !FileExist(eAIGroup.GetStorageDirectory(SgcPersistenceName()) + eAIGroup.BASENAME))
		{
			ai.m_eAI_GroupMemberID = group.m_NextGroupMemberID++;
			SgcTrackPersistentGroup(group, SgcPersistenceName());
			m_SgcNextWorldSave = GetGame().GetTickTime() + Math.RandomFloat(3.0, 25.0);
		}
		m_CmdStatus = "done";
	}

	// Koerpergebundener Zustand der Bridge-Instanz (pro Agenten-Id) darf den
	// Koerperwechsel (Spawn/Adopt nach Tod) nicht ueberleben: sonst zeigte der
	// neue Koerper sofort "folgt" (m_Following vom AutoFollowDriver des alten)
	// und die letzte Vor-Tod-Absicht (HUD-6). Laeuft VOR m_Npc = neu, damit der
	// Nahkampf-Lock noch am alten Koerper geloest wird.
	private void ResetBodyState()
	{
		m_SgcSubsurfaceTicks = 0;
		m_SgcLastSurfacePosition = vector.Zero;
		m_SgcNextRecovery = 0;
		ReleaseMeleeLock();
		m_Following = false;
		m_Slinged = false;
		m_Intent = "";
	}

	private void CmdMoveTo(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

#ifdef BS_BaseBuilding
		if (cmd.text == "sgc_walk_bs_floor")
		{
			SgcWalkBsFloor(cmd);
			return;
		}
#endif
		vector target;
		if (cmd.text == "sgc_handoff_approach")
		{
			if (!SgcHandoffApproachPosition(cmd.target, target) || !StartWalk(target))
				return;
			m_SgcPreciseMove = true;
			m_SgcHandoffTargetSlot = cmd.target;
			m_SgcHandoffDeadline = m_CmdStartTime + 28.0;
			m_CmdStatus = "running";
			return;
		}
		target = ResolvePos(cmd);
		bool precise = cmd.text == "sgc_timber_approach" && (SgcWorldSlot() || m_Id == "viktor" || m_Id == "hanna");
		if (cmd.text == "sgc_floor_supply_approach" && SgcWorldSlot())
			precise = true;
		if (precise && Dist2D(m_Npc.GetPosition(), target) > 20.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Precise approaches require a nearby destination";
			return;
		}
		if (precise || (cmd.y <= 0 && cmd.id.IndexOf("sgc-world-") == 0 && SgcPersistenceName() != ""))
		{
			vector cleared;
			if (!SgcSpawnClearance.Find(target, m_Npc, cleared) || (precise && Dist2D(cleared, target) > 0.65))
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "No dry, clear ground near the planned waypoint";
				return;
			}
			target = cleared;
		}
		if (!StartWalk(target))
			return;

		m_SgcPreciseMove = precise;
		m_CmdStatus = "running";
	}

	private void CmdStop()
	{
		if (!NpcReady())
			return;

		m_Slinged = false;   // Stehenbleiben beendet den Sprint-Marsch
		// ZUERST aus der Spielergruppe loesen: ein HALT-Wegpunkt in der vom
		// Spieler gefuehrten Gruppe friert sonst ALLE KI dauerhaft ein (eAI
		// macht die erste KI zum Formations-Anker, der Wegpunkt bleibt ewig).
		EnsureOwnGroup();

		eAIGroup group = m_Npc.GetGroup();
		if (group)
		{
			group.ClearWaypoints();
			group.AddWaypoint(m_Npc.GetPosition());
			group.SetWaypointBehaviour(eAIWaypointBehavior.HALT);
		}

		m_Npc.SetMovementSpeedLimits(2.0, 3.0);
		m_CmdStatus = "done";
	}

	// --- Spieler-Direktbefehle ---------------------------------------------
	// Vom Spieler per Taste oder Radialmenue ausgeloest. Umgehen die
	// Gehirn-Schleife (kein Umweg ueber commands_<id>.json), damit Stopp und
	// "geh dorthin" ohne Latenz greifen. Das Gehirn uebernimmt beim naechsten
	// Tick wieder, falls es eine eigene Bewegung will.

	bool MatchesNetworkId(int low, int high)
	{
		if (!m_Npc)
			return false;
		int l, h;
		m_Npc.GetNetworkID(l, h);
		return (l == low && h == high);
	}

	// Sofort stehenbleiben - gleiche Mechanik wie CmdStop.
	void PlayerHalt()
	{
		if (!NpcReady())
			return;
		ReleaseClaim();
		m_PickupItem = null;
		m_PickupWalking = false;
		ReleaseMeleeLock();
		m_EngageTarget = null;
		m_CorpseTarget = null;
		m_HarvestTarget = null;
		m_HuntTarget = null;
		m_CmdId = "player_halt";
		m_CmdAction = "stop";
		CmdStop();
	}

	// Zum angegebenen Punkt gehen. y aus der Bodenhoehe, wenn nicht gesetzt.
	void PlayerGoto(vector pos)
	{
		if (!NpcReadyOnFoot())
			return;
		ReleaseClaim();
		m_PickupItem = null;
		m_PickupWalking = false;
		ReleaseMeleeLock();
		m_EngageTarget = null;
		m_CorpseTarget = null;
		m_HarvestTarget = null;
		m_HuntTarget = null;
		m_CmdId = "player_goto";
		m_CmdAction = "move_to";
		m_SgcHandoffTargetSlot = "";
		m_SgcPreciseMove = false;
		m_CmdDetail = "";
		if (pos[1] <= 0)
			pos[1] = GetGame().SurfaceY(pos[0], pos[2]);
		if (StartWalk(pos))
			m_CmdStatus = "running";
	}

	// Einen NPC per NetworkID ansprechen (Einzelsteuerung)
	static void RouteHalt(int low, int high)
	{
		foreach (string idH, IsuBridge instH : s_Instances)
		{
			if (instH.MatchesNetworkId(low, high))
			{
				instH.PlayerHalt();
				return;
			}
		}
	}

	static void RouteGoto(int low, int high, vector pos)
	{
		foreach (string idG, IsuBridge instG : s_Instances)
		{
			if (instG.MatchesNetworkId(low, high))
			{
				instG.PlayerGoto(pos);
				return;
			}
		}
	}

	// Alle Agenten gemeinsam (Gruppensteuerung)
	static void RouteHaltAll()
	{
		foreach (string idHA, IsuBridge instHA : s_Instances)
			instHA.PlayerHalt();
	}

	static void RouteGotoAll(vector pos)
	{
		foreach (string idGA, IsuBridge instGA : s_Instances)
			instGA.PlayerGoto(pos);
	}

	// Naechster Agent zur Spielerposition (Einzelsteuerung, wenn der Spieler
	// nicht praezise auf einen NPC zielt, z.B. bei "geh dorthin").
	static IsuBridge FindNearestInstance(vector ppos)
	{
		IsuBridge best = null;
		float bestD = 1.0e10;
		foreach (string idN, IsuBridge instN : s_Instances)
		{
			if (!instN.m_Npc || !instN.m_Npc.IsAlive())
				continue;
			float d = vector.Distance(instN.m_Npc.GetPosition(), ppos);
			if (d < bestD)
			{
				bestD = d;
				best = instN;
			}
		}
		return best;
	}

	static void RouteHaltNearest(vector ppos)
	{
		IsuBridge b = FindNearestInstance(ppos);
		if (b)
			b.PlayerHalt();
	}

	static void RouteGotoNearest(vector ppos, vector dest)
	{
		IsuBridge b = FindNearestInstance(ppos);
		if (b)
			b.PlayerGoto(dest);
	}

	// --- Radialmenue-Aktionen: nutzen die bestehenden Cmd*-Handler ueber ein
	// synthetisiertes IsuCommand wieder, mit demselben Inline-Reset wie
	// PlayerHalt/PlayerGoto (umgehen die Gehirn-Schleife). ---

	private void ResetForPlayerCmd()
	{
		ReleaseClaim();
		m_PickupItem = null;
		m_PickupWalking = false;
		ReleaseMeleeLock();
		m_EngageEscalated = "";
		m_EngageTarget = null;
		m_CorpseTarget = null;
		m_HarvestTarget = null;
		m_HuntTarget = null;
	}

	// Dem ausloesenden Spieler in Formation folgen (Gruppenbeitritt).
	// Stern = kein Namensfilter (CmdFollow nimmt dann den naechsten Spieler).
	void PlayerFollow(string playerName)
	{
		if (!NpcReady())
			return;
		if (playerName == "*")
			playerName = "";
		ResetForPlayerCmd();
		m_CmdId = "player_follow";
		m_CmdAction = "follow";
		IsuCommand c = new IsuCommand();
		c.action = "follow";
		c.text = playerName;
		CmdFollow(c);
	}

	// Naechste Leiche/Behaelter in 50 m ausraeumen.
	void PlayerLoot()
	{
		if (!NpcReadyOnFoot())
			return;
		ResetForPlayerCmd();
		m_CmdId = "player_loot";
		m_CmdAction = "loot_container";
		IsuCommand c = new IsuCommand();
		c.action = "loot_container";
		c.text = "";
		CmdLootContainer(c, false);
	}

	// Naechsten Infizierten in 100 m angreifen.
	void PlayerEngage()
	{
		if (!NpcReadyOnFoot())
			return;
		ResetForPlayerCmd();
		m_CmdId = "player_engage";
		m_CmdAction = "engage";
		IsuCommand c = new IsuCommand();
		c.action = "engage";
		CmdEngage(c);
	}

	// "Hol das" (Radial-Zeiger auf ein Item): hingehen, aufheben und danach
	// anziehen/schultern. Reutzt die Pickup-Maschinerie (CmdPickup laeuft zum
	// naechsten passenden Bodenitem und hebt es auf); m_CmdAction="fetch" sorgt
	// dafuer, dass DoTakePickupItem im Anschluss CmdWear ausloest.
	void PlayerFetch(string cls)
	{
		if (!NpcReadyOnFoot())
			return;
		if (cls == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "fetch braucht Classname";
			return;
		}
		ResetForPlayerCmd();
		m_CmdId = "player_fetch";
		m_CmdAction = "fetch";
		IsuCommand c = new IsuCommand();
		c.action = "pickup";
		c.text = cls;
		CmdPickup(c);
	}

	static void RouteFollow(int low, int high, string name)
	{
		foreach (string idFo, IsuBridge instFo : s_Instances)
		{
			if (instFo.MatchesNetworkId(low, high))
			{
				instFo.PlayerFollow(name);
				return;
			}
		}
	}

	static void RouteFollowNearest(vector ppos, string name)
	{
		IsuBridge b = FindNearestInstance(ppos);
		if (b)
			b.PlayerFollow(name);
	}

	static void RouteLoot(int low, int high)
	{
		foreach (string idLo, IsuBridge instLo : s_Instances)
		{
			if (instLo.MatchesNetworkId(low, high))
			{
				instLo.PlayerLoot();
				return;
			}
		}
	}

	static void RouteLootNearest(vector ppos)
	{
		IsuBridge b = FindNearestInstance(ppos);
		if (b)
			b.PlayerLoot();
	}

	static void RouteFetch(int low, int high, string cls)
	{
		foreach (string idFe, IsuBridge instFe : s_Instances)
		{
			if (instFe.MatchesNetworkId(low, high))
			{
				instFe.PlayerFetch(cls);
				return;
			}
		}
	}

	static void RouteFetchNearest(vector ppos, string cls)
	{
		IsuBridge b = FindNearestInstance(ppos);
		if (b)
			b.PlayerFetch(cls);
	}

	static void RouteEngage(int low, int high)
	{
		foreach (string idEn, IsuBridge instEn : s_Instances)
		{
			if (instEn.MatchesNetworkId(low, high))
			{
				instEn.PlayerEngage();
				return;
			}
		}
	}

	static void RouteEngageNearest(vector ppos)
	{
		IsuBridge b = FindNearestInstance(ppos);
		if (b)
			b.PlayerEngage();
	}

	// Befehlsrad/Direkttasten: der 4_World-RPC-Handler (IsuArenaControl) legt
	// den Befehl in npc_command.txt ab; dieser Tick (alle 0,5 s, einmal pro
	// Mission - nicht pro Agent) liest ihn und fuehrt ihn aus. Die Datei wird
	// beim Mission-Start geleert, daher startet s_LastNpcSeq bei 0.
	static int s_LastNpcSeq = 0;
	static void TickNpcCommand()
	{
		if (!FileExist("$profile:IsuSurvivor/npc_command.txt"))
			return;
		FileHandle fh = OpenFile("$profile:IsuSurvivor/npc_command.txt", FileMode.READ);
		if (fh == 0)
			return;
		string seqLine;
		string cmdLine;
		FGets(fh, seqLine);
		FGets(fh, cmdLine);
		CloseFile(fh);
		int seq = seqLine.ToInt();
		if (seq <= s_LastNpcSeq || cmdLine == "")
			return;
		s_LastNpcSeq = seq;
		OnPlayerNpcCommand(cmdLine);
	}

	// Parser fuer den Spieler-Direktbefehl-RPC. Formate (mode = single|nearest|all):
	//   halt|single|<low>|<high>
	//   halt|nearest|<px>|<pz>
	//   halt|all
	//   goto|single|<low>|<high>|<x>|<z>
	//   goto|nearest|<px>|<pz>|<x>|<z>
	//   goto|all|<x>|<z>
	static void OnPlayerNpcCommand(string line)
	{
		Print("[IsuSurvivor] Spieler-Direktbefehl: " + line);

		array<string> p = new array<string>();
		line.Split("|", p);
		if (p.Count() < 2)
			return;

		string action = p[0];
		string mode = p[1];

		if (action == "halt")
		{
			if (mode == "all")
				RouteHaltAll();
			else if (mode == "nearest" && p.Count() >= 4)
				RouteHaltNearest(Vector(p[2].ToFloat(), 0, p[3].ToFloat()));
			else if (mode == "single" && p.Count() >= 4)
				RouteHalt(p[2].ToInt(), p[3].ToInt());
			return;
		}

		if (action == "goto")
		{
			if (mode == "all" && p.Count() >= 4)
				RouteGotoAll(Vector(p[2].ToFloat(), 0, p[3].ToFloat()));
			else if (mode == "nearest" && p.Count() >= 6)
				RouteGotoNearest(Vector(p[2].ToFloat(), 0, p[3].ToFloat()), Vector(p[4].ToFloat(), 0, p[5].ToFloat()));
			else if (mode == "single" && p.Count() >= 6)
				RouteGoto(p[2].ToInt(), p[3].ToInt(), Vector(p[4].ToFloat(), 0, p[5].ToFloat()));
			return;
		}

		// Radialmenue-Aktionen. follow traegt zusaetzlich den Spielernamen als
		// letztes Feld (Client sanitisiert das '|' weg).
		if (action == "follow")
		{
			if (mode == "single" && p.Count() >= 5)
				RouteFollow(p[2].ToInt(), p[3].ToInt(), p[4]);
			else if (mode == "nearest" && p.Count() >= 5)
				RouteFollowNearest(Vector(p[2].ToFloat(), 0, p[3].ToFloat()), p[4]);
			return;
		}

		if (action == "loot")
		{
			if (mode == "single" && p.Count() >= 4)
				RouteLoot(p[2].ToInt(), p[3].ToInt());
			else if (mode == "nearest" && p.Count() >= 4)
				RouteLootNearest(Vector(p[2].ToFloat(), 0, p[3].ToFloat()));
			return;
		}

		if (action == "engage")
		{
			if (mode == "single" && p.Count() >= 4)
				RouteEngage(p[2].ToInt(), p[3].ToInt());
			else if (mode == "nearest" && p.Count() >= 4)
				RouteEngageNearest(Vector(p[2].ToFloat(), 0, p[3].ToFloat()));
			return;
		}

		// "Hol das" (Radial-Zeiger auf ein Item). Letztes Feld = Item-Classname.
		//   fetch|single|<low>|<high>|<classname>
		//   fetch|nearest|<px>|<pz>|<classname>
		if (action == "fetch")
		{
			if (mode == "single" && p.Count() >= 5)
				RouteFetch(p[2].ToInt(), p[3].ToInt(), p[4]);
			else if (mode == "nearest" && p.Count() >= 5)
				RouteFetchNearest(Vector(p[2].ToFloat(), 0, p[3].ToFloat()), p[4]);
			return;
		}
	}

	private void CmdDespawn()
	{
		if (!m_Npc)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein npc vorhanden";
			return;
		}

		ReleaseClaim();
		IsuAgentRegistry.Unregister(m_Npc);
		if (s_MarkerModule)
			RemoveAgentMapMarker(m_NpcName);
		GetGame().ObjectDelete(m_Npc);
		m_Npc = null;
		m_CmdStatus = "done";
	}

	// Fraktions-Fabrik fuer den Arena-Hostilitaetsmodus
	private eAIFaction CreateFactionByName(string name)
	{
		switch (name)
		{
			case "west":
				return new eAIFactionWest();
			case "east":
				return new eAIFactionEast();
			case "mercenaries":
				return new eAIFactionMercenaries();
			case "raiders":
				return new eAIFactionRaiders();
		}
		return new eAIFactionCivilian();
	}

	// ----------------------------------------------------- Survival-Kommandos

	private bool SgcWeaponAcceptsPile(Weapon_Base weapon, string pile)
	{
		string config = "CfgWeapons " + weapon.GetType();
		TStringArray types = new TStringArray();
		GetGame().ConfigGetTextArray(config + " chamberableFrom", types);
		if (types.Find(pile) >= 0)
			return true;
		types.Clear();
		GetGame().ConfigGetTextArray(config + " magazines", types);
		foreach (string type : types)
		{
			TStringArray accepted = new TStringArray();
			GetGame().ConfigGetTextArray("CfgMagazines " + type + " ammoItems", accepted);
			if (accepted.Find(pile) >= 0)
				return true;
		}
		return false;
	}

	private void SgcUnloadMagazine(string type)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		m_CmdDetail = "No spare magazine with recoverable ammunition";
		if (m_Npc.m_eAI_IsFightingFSM || type == "" || type.IndexOf("Ammo") == 0)
			return;
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		foreach (EntityAI entity : inventory)
		{
			Magazine magazine = Magazine.Cast(entity);
			if (!magazine || magazine.GetType() != type || magazine.IsRuined() || magazine.GetAmmoCount() == 0 || Weapon_Base.Cast(magazine.GetHierarchyParent()))
				continue;
			foreach (EntityAI carriedEntity : inventory)
			{
				Weapon_Base existing = Weapon_Base.Cast(carriedEntity);
				if (existing && !existing.IsRuined() && SgcAmmoFits(existing, magazine))
					return;
			}
			int recovered = 0;
			for (int i = 0; i < 6 && magazine.GetAmmoCount() > 0; i++)
			{
				float damage;
				string cartridge;
				if (!magazine.ServerAcquireCartridge(damage, cartridge))
					break;
				string pile = GetGame().ConfigGetTextOut("CfgAmmo " + cartridge + " spawnPileType");
				bool useful = false;
				foreach (EntityAI firearm : inventory)
				{
					Weapon_Base weapon = Weapon_Base.Cast(firearm);
					if (weapon && !weapon.IsRuined() && SgcWeaponAcceptsPile(weapon, pile))
					{
						useful = true;
						break;
					}
				}
				if (!useful || pile == "" || !DayZPlayerUtils.HandleStoreCartridge(m_Npc, null, -1, damage, cartridge, pile, false))
				{
					magazine.ServerStoreCartridge(damage, cartridge);
					break;
				}
				recovered++;
			}
			if (recovered > 0)
			{
				m_CmdStatus = "done";
				m_CmdDetail = "Recovered " + recovered.ToString() + " cartridges from " + type;
			}
			return;
		}
	}

	private void SgcAttachWeaponItem(ItemBase item)
	{
		m_CmdStatus = "failed";
		m_CmdDetail = "No compatible free slot on a carried weapon";
		if (m_Npc.m_eAI_IsFightingFSM || item.IsRuined() || !item.IsTakeable() || item.Expansion_IsInventoryLocked() || GroundItemKind(item) != "attachment")
			return;
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		TStringArray slots = new TStringArray();
		item.ConfigGetTextArray("inventorySlot", slots);
		foreach (EntityAI entity : inventory)
		{
			Weapon_Base weapon = Weapon_Base.Cast(entity);
			if (!weapon || weapon.IsRuined())
				continue;
			foreach (string slotName : slots)
			{
				int slot = InventorySlots.GetSlotIdFromString(slotName);
				if (slot < 0 || !weapon.GetInventory().CanAddAttachmentEx(item, slot))
					continue;
				InventoryLocation destination = new InventoryLocation();
				destination.SetAttachment(weapon, item, slot);
				if (m_Npc.eAI_TakeItemToLocation(item, destination) && item.GetHierarchyParent() == weapon)
				{
					m_CmdStatus = "done";
					m_CmdDetail = "Attached " + item.GetType() + " to " + weapon.GetType();
				}
				return;
			}
		}
	}

	private bool SgcAmmoFits(Weapon_Base weapon, Magazine ammo)
	{
		string config = "CfgWeapons " + weapon.GetType();
		TStringArray types = new TStringArray();
		GetGame().ConfigGetTextArray(config + " magazines", types);
		if (types.Find(ammo.GetType()) >= 0)
			return true;
		return SgcWeaponAcceptsPile(weapon, ammo.GetType());
	}

	private int SgcUsableRounds(Weapon_Base weapon, array<EntityAI> inventory)
	{
		int rounds = Isu_WeaponAmmoCount(weapon);
		foreach (EntityAI entity : inventory)
		{
			Magazine ammo = Magazine.Cast(entity);
			if (ammo && !ammo.IsRuined() && !Weapon_Base.Cast(ammo.GetHierarchyParent()) && SgcAmmoFits(weapon, ammo))
				rounds += ammo.GetAmmoCount();
		}
		return rounds;
	}

	private void SgcTakeWeaponLoot(ItemBase candidate)
	{
		m_CmdStatus = "failed";
		if (m_Npc.m_eAI_IsFightingFSM || candidate.IsRuined() || !candidate.IsTakeable() || candidate.Expansion_IsInventoryLocked())
		{
			m_CmdDetail = "Weapon loot is unavailable or the survivor is fighting";
			return;
		}
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		Weapon_Base weapon = Weapon_Base.Cast(candidate);
		Magazine ammo = Magazine.Cast(candidate);
		Weapon_Base best;
		int bestRounds;
		bool fits;
		foreach (EntityAI entity : inventory)
		{
			Weapon_Base carriedWeapon = Weapon_Base.Cast(entity);
			if (!carriedWeapon || carriedWeapon.IsRuined())
				continue;
			int rounds = SgcUsableRounds(carriedWeapon, inventory);
			if (!best || (rounds > 0 && bestRounds == 0) || (rounds > 0 && bestRounds > 0 && m_Npc.eAI_WeaponSelection(best, carriedWeapon)))
			{
				best = carriedWeapon;
				bestRounds = rounds;
			}
			if (ammo && SgcAmmoFits(carriedWeapon, ammo))
				fits = true;
		}
		if (m_CmdAction == "sgc_pickup_ammunition" && (!ammo || !fits || ammo.GetAmmoCount() <= 0))
		{
			m_CmdDetail = "Ammunition is empty or does not fit";
			return;
		}
		if (m_CmdAction == "sgc_pickup_firearm" && !weapon)
			return;
		if (weapon && best)
		{
			int candidateRounds = SgcUsableRounds(weapon, inventory);
			if (candidateRounds == 0 || (!m_SgcKeepPrimary && bestRounds > 0 && !m_Npc.eAI_WeaponSelection(best, weapon) && candidateRounds <= bestRounds + 12))
			{
				m_CmdDetail = "Kept " + best.GetType() + " (" + bestRounds.ToString() + " rounds); candidate has " + candidateRounds.ToString();
				return;
			}
		}
		InventoryLocation destination;
		if (m_Npc.eAI_FindFreeInventoryLocationFor(candidate, 0, destination) && m_Npc.eAI_TakeItemToLocation(candidate, destination) && candidate.GetHierarchyRoot() == m_Npc)
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Picked up " + candidate.GetType();
			return;
		}
		ItemBase previous = ItemBase.Cast(m_Npc.GetEntityInHands());
		bool dropped = false;
		if (previous && weapon && !m_SgcKeepPrimary && weapon.Expansion_HasAmmo() && (Weapon_Base.Cast(previous) || previous.Expansion_IsMeleeWeapon()))
		{
			if (!m_Npc.eAI_TakeItemToInventory(previous, false) || m_Npc.GetEntityInHands() == previous)
				dropped = m_Npc.eAI_DropItem(previous, false, true, false);
		}
		if (!m_Npc.GetEntityInHands() && m_Npc.eAI_FindFreeInventoryLocationFor(candidate, FindInventoryLocationType.HANDS, destination) && m_Npc.eAI_TakeItemToLocation(candidate, destination) && candidate.GetHierarchyRoot() == m_Npc)
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Equipped " + candidate.GetType();
			if (dropped && previous)
				m_CmdDetail += "; replaced " + previous.GetType();
			return;
		}
		if (dropped && previous && !previous.GetHierarchyParent() && !m_Npc.GetEntityInHands() && m_Npc.eAI_FindFreeInventoryLocationFor(previous, FindInventoryLocationType.HANDS, destination))
			m_Npc.eAI_TakeItemToLocation(previous, destination);
		m_CmdDetail = "No room to equip " + candidate.GetType();
		if (dropped && previous && previous.GetHierarchyRoot() != m_Npc)
			m_CmdDetail += "; previous weapon is on the ground";
	}

	private void CmdPickup(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		m_PickupFilter = cmd.text;
		m_PickupDeadline = GetGame().GetTickTime() + 60.0;
		m_SgcKeepPrimary = m_CmdAction == "sgc_pickup_firearm" && cmd.target == "reserve";
		ItemBase item = FindNearestGroundItem(cmd.text, 50.0);
		if (!item)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein passendes Bodenitem in 50 m (filter: " + cmd.text + ")";
			return;
		}

		m_PickupItem = item;
		ClaimItem(item);

		float dist = Dist2D(m_Npc.GetPosition(), item.GetPosition());
		if (dist <= 2.0)
		{
			DoTakePickupItem();
			return;
		}

		if (!StartWalk(item.GetPosition()))
			return;

		m_PickupWalking = true;
		m_CmdStatus = "running";
	}

	private void DoTakePickupItem()
	{
		if (!m_PickupItem)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Item verschwunden";
			return;
		}

		// Hat es sich jemand anders inzwischen geschnappt (steckt jetzt in
		// einem Inventar)? Dann nicht aus fremder Tasche ziehen.
		if (m_PickupItem.GetHierarchyParent())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "wurde gerade von jemandem aufgehoben";
			m_PickupItem = null;
			m_PickupWalking = false;
			ReleaseClaim();
			return;
		}

		string type = m_PickupItem.GetType();
		// Nach dem Anlaufen erneut die echte 3D-Reichweite pruefen; ein Item
		// im Stockwerk darueber oder inzwischen weggerolltes Loot bleibt liegen.
		if (vector.Distance(m_Npc.GetPosition(), m_PickupItem.GetPosition()) > 2.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Bodenitem ausser Reichweite (max. 2 m): " + type;
			m_PickupItem = null;
			m_PickupWalking = false;
			ReleaseClaim();
			return;
		}

		if (m_CmdAction == "sgc_attach_weapon_item" || m_CmdAction == "sgc_pickup_firearm" || m_CmdAction == "sgc_pickup_ammunition")
		{
			if (m_CmdAction == "sgc_attach_weapon_item")
				SgcAttachWeaponItem(m_PickupItem);
			else
				SgcTakeWeaponLoot(m_PickupItem);
			m_PickupItem = null;
			m_PickupWalking = false;
			ReleaseClaim();
			return;
		}
		// Pickup darf vorhandene Ausruestung nicht ablegen oder ersetzen.
		// EnsureHandsFree droppte bei vollem Cargo die getragene Frucht und
		// erzeugte so endlose Apple/Pear-Wechsel. Der Expansion-Loot-Impl-Pfad
		// kann zudem Kleidung tauschen. Hier nur einen wirklich FREIEN Platz
		// nehmen: zuerst Cargo/Attachment, danach eine bereits freie Hand.
		InventoryLocation pickupLocation;
		bool pickupSpace = m_Npc.eAI_FindFreeInventoryLocationFor(m_PickupItem, 0, pickupLocation);
		bool collectingTimber = m_PickupFilter == type && (type == "WoodenLog" || type == "WoodenPlank");
		if (!pickupSpace && collectingTimber && m_PickupItem.IsTakeable() && !m_PickupItem.Expansion_IsInventoryLocked())
			SgcStowHeldItem();
		if (!pickupSpace && !m_Npc.GetHumanInventory().GetEntityInHands())
			pickupSpace = m_Npc.eAI_FindFreeInventoryLocationFor(m_PickupItem, FindInventoryLocationType.HANDS, pickupLocation);
		bool pickupTaken = false;
		if (pickupSpace && m_PickupItem.IsTakeable() && !m_PickupItem.Expansion_IsInventoryLocked())
			pickupTaken = m_Npc.eAI_TakeItemToLocation(m_PickupItem, pickupLocation);
		// TakeItem(..., true) bestaetigt nur den Aktionsstart. Erst eine
		// synchrone Uebergabe UND die echte Inventar-Hierarchie sind Erfolg.
		if (pickupTaken && m_PickupItem.GetHierarchyRoot() == m_Npc)
		{
			m_PickupItem = null;
			m_PickupWalking = false;
			ReleaseClaim();
			// "fetch" (Radial-Zeiger "Hol das"): direkt nach dem Aufheben anziehen
			// bzw. schultern. CmdWear findet das Stueck jetzt im Inventar und
			// uebernimmt die volle Blocker-/Inhalt-Sicherung. Hat es keinen
			// Body-Slot (Nahrung, Munition), meldet CmdWear das - aufgehoben ist es
			// trotzdem schon.
			if (m_CmdAction == "fetch")
			{
				IsuCommand wc = new IsuCommand();
				wc.action = "wear";
				wc.text = type;
				CmdWear(wc);
			}
			else
			{
				m_CmdStatus = "done";
				m_CmdDetail = type;
			}
			return;
		}

		m_CmdStatus = "failed";
		if (!pickupSpace)
			m_CmdDetail = "Inventar und Haende voll - kein Platz fuer " + type + " (erst bewusst Platz schaffen)";
		else
			m_CmdDetail = "Aufnahme fehlgeschlagen oder Item gesperrt: " + type;
		m_PickupItem = null;
		m_PickupWalking = false;
		ReleaseClaim();
	}

	// --- Loot-Claims: ein Bodenitem gehoert dem Bot, der es zuerst anlaeuft ---
	private void ClaimItem(EntityAI item)
	{
		ReleaseClaim();
		if (item)
		{
			s_PickupClaims.Set(item, this);
			m_ClaimedItem = item;
		}
	}

	private void ReleaseClaim()
	{
		if (m_ClaimedItem)
		{
			if (s_PickupClaims.Contains(m_ClaimedItem))
				s_PickupClaims.Remove(m_ClaimedItem);
			m_ClaimedItem = null;
		}
	}

	private bool IsClaimedByOther(EntityAI item)
	{
		if (!s_PickupClaims.Contains(item))
			return false;
		IsuBridge owner = s_PickupClaims.Get(item);
		// Selbstheilend: ist der Eigentuemer tot/weg (Bot starb mitten im
		// pickup), verfaellt der Claim sofort - sonst bliebe das Item ewig
		// fuer alle gesperrt.
		if (!owner || !owner.m_Npc || !owner.m_Npc.IsAlive())
		{
			s_PickupClaims.Remove(item);
			return false;
		}
		return (owner != this);
	}

	// Reife Feldfruechte: dieselbe Harvest-Methode wie ActionHarvestCrops.
	// Kein kuenstliches Wachstum oder Item-Spawning; nur reife Pflanzen in
	// Reichweite. Anlaufen erledigt der Daemon als separaten Handlungsschritt.
	private void CmdHarvestCrops()
	{
		if (!NpcReadyOnFoot())
			return;
		array<Object> cropObjects = new array<Object>();
		array<CargoBase> cropCargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), 3.0, cropObjects, cropCargos);
		foreach (Object cropObj : cropObjects)
		{
			GardenBase cropGarden = GardenBase.Cast(cropObj);
			if (!cropGarden)
				continue;
			array<ref Slot> cropSlots = cropGarden.GetSlots();
			for (int cropIndex = 0; cropIndex < cropSlots.Count(); cropIndex++)
			{
				PlantBase cropPlant = cropSlots.Get(cropIndex).GetPlant();
				if (!cropPlant || !cropPlant.IsHarvestable())
					continue;
				string cropType = cropPlant.GetCropsType();
				cropPlant.Harvest(m_Npc);
				m_CmdStatus = "done";
				m_CmdDetail = cropType + " geerntet, liegt am Boden zum Aufnehmen";
				return;
			}
		}
		m_CmdStatus = "failed";
		m_CmdDetail = "keine reifen Feldfruechte in 3 m; Garten aufsuchen oder Wachstum abwarten";
	}

	// Tierkadaver verwerten (Jagd): braucht ein Schneidwerkzeug, laeuft zum
	// naechsten toten Tier (<=50 m), zerlegt es zu Fleisch und loescht den
	// Kadaver. cmd.text = optionaler Classname-Filter (z.B. "Capra").
	private void CmdHarvest(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		if (!FindKnife())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Schneidwerkzeug (Messer/Machete/Axt) im Inventar";
			return;
		}

		AnimalBase target = null;
		float nearest = 51.0;
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), 50.0, objects, cargos);

		foreach (Object obj : objects)
		{
			AnimalBase animal = AnimalBase.Cast(obj);
			if (!animal || animal.IsAlive())
				continue;
			if (cmd.text != "" && !animal.GetType().Contains(cmd.text))
				continue;
			float dist = vector.Distance(m_Npc.GetPosition(), animal.GetPosition());
			if (dist < nearest)
			{
				nearest = dist;
				target = animal;
			}
		}

		if (!target)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Tierkadaver in 50 m (kind=animal_corpse in der Umgebung)";
			return;
		}

		m_HarvestTarget = target;

		if (Dist2D(m_Npc.GetPosition(), target.GetPosition()) <= 3.0)
		{
			DoHarvest();
			return;
		}

		if (!StartWalk(target.GetPosition()))
			return;

		m_CmdStatus = "running";
	}

	private void DoHarvest()
	{
		if (!m_HarvestTarget)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Tierkadaver verschwunden";
			return;
		}

		if (m_HarvestTarget.IsAlive())
		{
			m_HarvestTarget = null;
			m_CmdStatus = "failed";
			m_CmdDetail = "das Tier lebt noch - erst erlegen";
			return;
		}

		int count;
		string meat = MeatFor(m_HarvestTarget.GetType(), count);
		string animalName = m_HarvestTarget.GetType();
		int inInv = 0;
		int onGround = 0;
		vector pos = m_Npc.GetPosition();

		for (int i = 0; i < count; i++)
		{
			EntityAI created = m_Npc.GetInventory().CreateInInventory(meat);
			if (created)
			{
				inInv++;
			}
			else
			{
				GetGame().CreateObjectEx(meat, pos, ECE_PLACE_ON_SURFACE);
				onGround++;
			}
		}

		GetGame().ObjectDelete(m_HarvestTarget);
		m_HarvestTarget = null;
		m_CmdStatus = "done";
		m_CmdDetail = animalName + " verwertet: " + inInv.ToString() + "x " + meat + " im Inventar";
		if (onGround > 0)
			m_CmdDetail = m_CmdDetail + ", " + onGround.ToString() + "x am Boden (Inventar voll)";
	}

	// Schneidwerkzeug im Inventar des NPC (fuers Zerlegen)
	private ItemBase FindKnife()
	{
		array<EntityAI> knifeItems = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, knifeItems);
		foreach (EntityAI ent : knifeItems)
		{
			ItemBase it = ItemBase.Cast(ent);
			if (!it)
				continue;
			string t = it.GetType();
			if (t.Contains("Knife") || t.Contains("Machete") || t.Contains("Cleaver") || t.Contains("Sickle") || t.Contains("Axe") || t.Contains("Hatchet") || t.Contains("Sword") || t.Contains("Bayonet"))
				return it;
		}
		return null;
	}

	// Tierart -> Fleischsorte + Stueckzahl (vereinfachtes Zerlegen)
	private string MeatFor(string animalType, out int count)
	{
		count = 2;
		if (animalType.Contains("BosTaurus"))
		{
			count = 6;
			return "BeefSteakMeat";
		}
		if (animalType.Contains("SusScrofa") || animalType.Contains("SusDomesticus"))
		{
			count = 4;
			return "BoarSteakMeat";
		}
		if (animalType.Contains("Cervus") || animalType.Contains("DamaDama") || animalType.Contains("Capreolus"))
		{
			count = 4;
			return "DeerSteakMeat";
		}
		if (animalType.Contains("CapraHircus"))
		{
			count = 3;
			return "GoatSteakMeat";
		}
		if (animalType.Contains("OvisAries"))
		{
			count = 3;
			return "MuttonSteakMeat";
		}
		if (animalType.Contains("Lepus"))
		{
			count = 2;
			return "RabbitLegMeat";
		}
		if (animalType.Contains("CanisLupus"))
		{
			count = 3;
			return "WolfSteakMeat";
		}
		if (animalType.Contains("Ursus"))
		{
			count = 6;
			return "BearSteakMeat";
		}
		return "ChickenBreastMeat";
	}

	// Jagd (Pirsch): lebendes PASSIVES Tier verfolgen und erlegen. Mit
	// schussbereiter Feuerwaffe in der Hand faellt das Tier auf 35 m
	// (Distanzschuss, serverseitig vereinfacht wie unpack_ammo/fish), sonst
	// muss der NPC auf 4 m heran - realistisch nur bei Huhn/Hase, Rehe
	// fliehen schneller. Raubtiere (Wolf/Baer) uebernimmt engage.
	// cmd.text = optionaler Classname-Filter (z.B. "Cervus" fuer Hirsch).
	// Danach harvest zum Zerlegen.
	private void CmdHunt(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		AnimalBase target = null;
		float nearest = 151.0;
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), 150.0, objects, cargos);

		foreach (Object obj : objects)
		{
			AnimalBase animal = AnimalBase.Cast(obj);
			if (!animal || !animal.IsAlive())
				continue;
			if (IsPredator(animal.GetType()))
				continue;
			if (cmd.text != "" && !animal.GetType().Contains(cmd.text))
				continue;
			float dist = vector.Distance(m_Npc.GetPosition(), animal.GetPosition());
			if (dist < nearest)
			{
				nearest = dist;
				target = animal;
			}
		}

		if (!target)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein lebendes Beutetier in 150 m (kind=animal in der Umgebung; Raubtiere: engage)";
			return;
		}

		m_HuntKillRange = 4.0;
		Weapon_Base wpn = Weapon_Base.Cast(m_Npc.GetHumanInventory().GetEntityInHands());
		if (wpn && !wpn.IsRuined() && wpn.Expansion_HasAmmo())
			m_HuntKillRange = 35.0;

		m_HuntTarget = target;
		m_Slinged = false;

		if (!StartWalk(target.GetPosition()))
			return;

		m_CmdStatus = "running";
		m_CmdDetail = target.GetType();
	}

	private void UpdateHunt()
	{
		if (!m_Npc || !m_Npc.IsAlive())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "npc gestorben";
			m_HuntTarget = null;
			return;
		}

		if (!m_HuntTarget)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Beutetier verschwunden";
			return;
		}

		if (!m_HuntTarget.IsAlive())
		{
			m_CmdStatus = "done";
			m_CmdDetail = m_HuntTarget.GetType() + " erlegt - jetzt harvest zum Zerlegen";
			m_HuntTarget = null;
			return;
		}

		float now = GetGame().GetTickTime();
		if (now - m_CmdStartTime > 120)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Beutetier entkommen (120 s) - mit schussbereiter Feuerwaffe in der Hand klappt die Jagd auf 35 m";
			m_HuntTarget = null;
			return;
		}

		vector targetPos = m_HuntTarget.GetPosition();
		float dist = vector.Distance(m_Npc.GetPosition(), targetPos);
		if (dist <= m_HuntKillRange)
		{
			string prey = m_HuntTarget.GetType();
			m_HuntTarget.SetHealth("", "", 0);
			m_CmdStatus = "done";
			m_CmdDetail = prey + " erlegt - jetzt harvest zum Zerlegen";
			m_HuntTarget = null;
			return;
		}

		// Beutetier bewegt sich (flieht): Wegpunkt nachziehen
		if (Dist2D(m_MoveTarget, targetPos) > 5.0)
			StartWalk(targetPos);
	}

	// Naechsten lootbaren Behaelter ausraeumen: Leichen (tote Infizierte,
	// Spieler, AI) und - wenn corpsesOnly false - alles am Boden mit Inhalt
	// (Rucksaecke, Kleidung, Kisten). cmd.text = optionaler Classname-Filter.
	private bool IsLootableAirdrop(EntityAI entity)
	{
#ifdef EXPANSIONMODMISSIONS
		if (GetGame().IsDedicatedServer())
		{
			ExpansionAirdropContainerBase_Server drop = ExpansionAirdropContainerBase_Server.Cast(entity);
			ItemBase item = ItemBase.Cast(entity);
			return drop && item && drop.Expansion_HasLanded() && !item.Expansion_IsInventoryLocked();
		}
#endif
		return false;
	}

	private void CmdLootContainer(IsuCommand cmd, bool corpsesOnly)
	{
		if (!NpcReadyOnFoot())
			return;

		EntityAI target = null;
		float nearest = 51.0;

		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), 50.0, objects, cargos);

		foreach (Object obj : objects)
		{
			EntityAI body = null;

			// Infizierte sind KEINE Man-Ableger (DayZCreatureAI) - beide Typen pruefen
			DayZInfected zombie = DayZInfected.Cast(obj);
			if (zombie && !zombie.IsAlive())
				body = zombie;

			if (!body)
			{
				Man man = Man.Cast(obj);
				if (man && man != m_Npc && !man.IsAlive())
					body = man;
			}

			if (!body && !corpsesOnly)
			{
				ItemBase ground = ItemBase.Cast(obj);
				// Zelte sind Lager-Stauraum (store_container), KEINE Loot-Quelle -
				// sonst raeumt ein NPC am gemeinsamen Lager das Squad-Zelt leer (zog
				// Birgits Bandagen raus). loot_container zielt nur auf Leichen/
				// Rucksaecke/Kisten.
				if (ground && !ground.GetHierarchyParent() && CountContents(ground) > 0 && !TentBase.Cast(ground))
					body = ground;
			}

			if (!body)
				continue;

			bool isDrop = body.GetType().IndexOf("ExpansionAirdropContainer") == 0;
			if (cmd.text == "sgc_landed_airdrop" && !isDrop)
				continue;
			if (isDrop && !IsLootableAirdrop(body))
				continue;
			if (body.GetType().IndexOf("BS_Hacked_Crate") == 0)
				continue;

			if (cmd.text != "" && cmd.text != "sgc_landed_airdrop" && !body.GetType().Contains(cmd.text))
				continue;

			float dist = vector.Distance(m_Npc.GetPosition(), body.GetPosition());
			if (dist < nearest)
			{
				nearest = dist;
				target = body;
			}
		}

		if (!target)
		{
			m_CmdStatus = "failed";
			if (corpsesOnly)
				m_CmdDetail = "keine Leiche in 50 m (kind=corpse in der Umgebung)";
			else
				m_CmdDetail = "nichts Lootbares mit Inhalt in 50 m (Leichen/Rucksaecke/Kisten)";
			return;
		}

		m_CorpseTarget = target;

		if (Dist2D(m_Npc.GetPosition(), target.GetPosition()) <= 3.0)
		{
			DoLootContainer();
			return;
		}

		if (!StartWalk(target.GetPosition()))
			return;

		m_CmdStatus = "running";
	}

	private void DoLootContainer()
	{
		if (!m_CorpseTarget)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Lootziel verschwunden";
			return;
		}

		bool isDrop = m_CorpseTarget.GetType().IndexOf("ExpansionAirdropContainer") == 0;
		if (isDrop && (!IsLootableAirdrop(m_CorpseTarget) || vector.Distance(m_Npc.GetPosition(), m_CorpseTarget.GetPosition()) > 3.5))
		{
			m_CorpseTarget = null;
			m_CmdStatus = "failed";
			m_CmdDetail = "The airdrop is out of reach or not ready for looting";
			return;
		}

		int taken = 0;
		int lootable = 0;   // wie viele echte Items lagen drin (Kleidung der
		                    // Zombies zaehlt nicht als lootbar)
		array<EntityAI> items = new array<EntityAI>();
		m_CorpseTarget.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		foreach (EntityAI ent : items)
		{
			if (ent == m_CorpseTarget)
				continue;

			ItemBase item = ItemBase.Cast(ent);
			if (!item || item.IsClothing())
				continue;

			lootable++;
			if (taken >= 12)
				continue;

			// Bulk-Uebernahme ohne Einzel-Animationen
			if (m_Npc.eAI_TakeItemToInventory(item, false) && (!isDrop || item.GetHierarchyRoot() == m_Npc))
				taken++;
		}

		m_CorpseTarget = null;

		if (taken == 0)
		{
			m_CmdStatus = "failed";
			// Zwei sehr verschiedene Ursachen klar trennen, sonst rennt der
			// Agent dieselbe Leiche immer wieder an
			if (lootable == 0)
				m_CmdDetail = "nichts Brauchbares drin (nur getragene Kleidung) - durchsucht, weitergehen";
			else
				m_CmdDetail = "Inventar voll - " + lootable.ToString() + " Item(s) blieben liegen (erst Platz schaffen)";
			return;
		}

		m_CmdStatus = "done";
		m_CmdDetail = taken.ToString() + " Item(s) uebernommen";
		if (isDrop)
			m_CmdDetail = "AirDrop: " + taken.ToString() + " items transferred";
	}

	// store_container: Gegenstueck zu loot. Items aus dem NPC-Inventar IN einen
	// nahen Container (Zelt/Kiste/Fass/Rucksack am Boden) legen. Genau das fehlte -
	// bisher konnten die Agenten nur nehmen oder auf den BODEN werfen (drop), nicht
	// verstauen, darum dumpten sie am Zelt alles auf den Boden.
	private void CmdStore(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		EntityAI target = null;
		float nearest = 51.0;

		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), 50.0, objects, cargos);

		foreach (Object obj : objects)
		{
			ItemBase cont = ItemBase.Cast(obj);
			if (!cont || cont == m_Npc)
				continue;
			// Eigenstaendiger Container am Boden MIT Cargo-Bereich (Zelt, Kiste,
			// Fass, Rucksack am Boden) - keine getragenen, keine Waffen ohne Cargo.
			if (cont.GetHierarchyParent() || !cont.GetInventory() || !cont.GetInventory().GetCargo())
				continue;

			float dist = vector.Distance(m_Npc.GetPosition(), cont.GetPosition());
			// Aufgebaute Zelte bevorzugen (Depot): ein Zelt in 35 m schlaegt einen
			// abgelegten Rucksack/Kochtopf in 6 m. Viktor verstaute 24.10. in einen
			// kleinen Behaelter neben dem Lagerzelt und hielt das Zelt danach fuer
			// "voll". Nur PITCHED (vanilla tentbase.c:21/459) - ein eingepacktes
			// Zelt am Boden ist kein Depot.
			TentBase storeTent = TentBase.Cast(cont);
			if (storeTent && storeTent.GetState() == TentBase.PITCHED)
				dist = dist - 30.0;
			if (dist < nearest)
			{
				nearest = dist;
				target = cont;
			}
		}

		if (!target)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Container mit Stauraum in 50 m (Zelt/Kiste/Fass am Boden)";
			return;
		}

		m_CorpseTarget = target;     // Lauf-Ziel (mit dem Loot-Zielfeld geteilt)
		m_StoreFilter = cmd.text;    // optionaler Item-Classname-Filter (leer = alles Lose)

		if (Dist2D(m_Npc.GetPosition(), target.GetPosition()) <= 3.0)
		{
			DoStore();
			return;
		}

		if (!StartWalk(target.GetPosition()))
			return;

		m_CmdStatus = "running";
	}

	private void DoStore()
	{
		if (!m_CorpseTarget)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Container verschwunden";
			return;
		}

		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		int stored = 0;
		int full = 0;
		foreach (EntityAI ent : items)
		{
			if (stored >= 12)
				break;

			ItemBase item = ItemBase.Cast(ent);
			if (!item || item.IsRuined())
				continue;

			// NUR lose Cargo-Items verstauen (Rucksack-/Westen-/Hosen-Inhalt) -
			// niemals getragene Ausruestung (ATTACHMENT) oder die Waffe in der
			// Hand (HANDS), sonst zieht sich der NPC selbst aus.
			InventoryLocation loc = new InventoryLocation();
			item.GetInventory().GetCurrentInventoryLocation(loc);
			if (loc.GetType() != InventoryLocationType.CARGO)
				continue;

			if (m_StoreFilter != "" && !item.GetType().Contains(m_StoreFilter))
				continue;

			if (m_CorpseTarget.GetInventory().TakeEntityToInventory(InventoryMode.SERVER, FindInventoryLocationType.CARGO, item))
				stored++;
			else
				full++;
		}

		EntityAI storeTarget = m_CorpseTarget;   // vor dem Nullen fuer die Diagnose merken
		m_CorpseTarget = null;
		m_StoreFilter = "";
		// Ziel-Typ in jede Meldung: "Container voll" ohne Typ fuehrte zur
		// Fehldiagnose "das LargeTent fasst kaum etwas" (Viktor 24.10.)
		string storeType = "Container";
		if (storeTarget)
			storeType = storeTarget.GetType();

		if (stored == 0)
		{
			m_CmdStatus = "failed";
			if (full > 0)
			{
				// "voll" vs. "nicht bereit" unterscheiden: ein FRISCH gestelltes,
				// noch nicht fertig aufgebautes Zelt gibt seinen Cargo erst beim
				// ersten Oeffnen frei - dann schlaegt TakeEntityToInventory fehl,
				// OBWOHL nichts drin ist. Das pauschale "Container voll" fuehrte
				// die Agenten zur Fehldiagnose "Zelt-Bug". GetItemCount==0 heisst:
				// leer, aber hat trotzdem nichts angenommen -> nicht voll.
				int cargoCount = -1;
				if (storeTarget != null && storeTarget.GetInventory() != null && storeTarget.GetInventory().GetCargo() != null)
					cargoCount = storeTarget.GetInventory().GetCargo().GetItemCount();

				if (cargoCount == 0)
					m_CmdDetail = "Container " + storeType + " nahm nichts an, ist aber leer - das Zelt ist evtl. noch nicht fertig aufgebaut. Kurz warten oder das Zelt einmal oeffnen, dann erneut versuchen (kein Bug).";
				else
					m_CmdDetail = "Container " + storeType + " voll (" + cargoCount.ToString() + " drin) - " + full.ToString() + " Item(s) passten nicht rein";
			}
			else
				m_CmdDetail = "nichts Loses zum Verstauen im Inventar (nur Getragenes/Waffe)";
			return;
		}

		m_CmdStatus = "done";
		m_CmdDetail = stored.ToString() + " Item(s) in " + storeType + " verstaut";
		if (full > 0)
			m_CmdDetail = m_CmdDetail + ", " + full.ToString() + " passten nicht mehr rein";
	}

	// Konserven oeffnen braucht Werkzeug (wie beim Spieler); Getraenkedosen
	// gehen von Hand.
	private bool HasCanOpeningTool()
	{
		// Enumeriert bewusst SELBST: ein geteiltes Array aus der foreach des
		// Aufrufers heraus nochmal zu iterieren liefert in EnforceScript
		// nicht alle Elemente (verschachtelte Iteration, selbes Objekt).
		array<EntityAI> tools = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, tools);

		foreach (EntityAI ent : tools)
		{
			string t = ent.GetType();
			if (t == "CanOpener")
				return true;
			if (t.Contains("Knife"))
				return true;
			if (t.Contains("Machete"))
				return true;
			if (t.Contains("Cleaver"))
				return true;
			if (t.Contains("Screwdriver"))
				return true;
			if (t.Contains("Hacksaw"))
				return true;
		}
		return false;
	}

	// Getraenkedosen (SodaCan_ColorBase) zaehlen als Getraenk, sind aber kein
	// IsLiquidContainer - gleiche Logik wie Expansions ExpansionIsLiquidItem().
	private bool IsDrinkItem(Edible_Base edible)
	{
		if (edible.IsLiquidContainer())
			return true;
		return edible.IsKindOf("SodaCan_ColorBase");
	}

	private bool IsMedicalItem(ItemBase item)
	{
		string medType = item.GetType();
		return medType == "VitaminBottle" || medType == "TetracyclineAntibiotics" || medType == "CharcoalTablets" || medType == "PainkillerTablets" || medType == "PurificationTablets" || medType == "DisinfectantAlcohol" || medType == "DisinfectantSpray" || medType == "BandageDressing" || medType == "IodineTincture" || medType == "ChelatingTablets";
	}

	private bool IsSafeDrink(Edible_Base edible)
	{
		if (edible.IsRuined() || edible.GetIsFrozen() || edible.GetAgents() != 0)
			return false;
		if (edible.GetTemperature() > PlayerConstants.CONSUMPTION_DAMAGE_TEMP_THRESHOLD)
			return false;
		if (edible.IsKindOf("SodaCan_ColorBase"))
			return true;
		int drinkType = edible.GetLiquidType();
		return drinkType == LIQUID_WATER || drinkType == LIQUID_CLEANWATER;
	}

	private bool IsSafeFood(Edible_Base edible)
	{
		if (IsMedicalItem(edible) || edible.IsRuined() || edible.GetIsFrozen())
			return false;
		if (edible.FilterAgents(edible.GetAgents()) != 0 || edible.GetTemperature() > PlayerConstants.CONSUMPTION_DAMAGE_TEMP_THRESHOLD)
			return false;
		if (edible.IsKindOf("HumanSteakMeat") || edible.IsKindOf("Guts"))
			return false;
		if (edible.GetFoodStage())
		{
			int foodStage = edible.GetFoodStageType();
			if (foodStage == FoodStageType.ROTTEN || foodStage == FoodStageType.BURNED)
				return false;
			if (edible.IsMeat() && foodStage != FoodStageType.BAKED && foodStage != FoodStageType.BOILED && foodStage != FoodStageType.DRIED)
				return false;
		}
		else if (edible.IsMeat())
			return false;
		return true;
	}

	// Verschlossen-Erkennung. Vanilla ist da uneinheitlich: manche Konserven
	// ueberschreiben IsOpen() (DogFoodCan), andere nicht (BakedBeansCan) -
	// die verlaessliche Konvention ist das "<Classname>_Opened"-Klassenpaar,
	// in das Open() die Dose verwandelt.
	private bool IsSealedCan(Edible_Base edible)
	{
		if (!edible.IsOpen())
			return true;
		string type = edible.GetType();
		if (type.Contains("_Opened"))
			return false;
		return GetGame().ConfigIsExisting("CfgVehicles " + type + "_Opened");
	}

	// Erstes offenes, konsumierbares Item der Kategorie; meldet nebenbei,
	// ob ein verschlossenes Exemplar gesehen wurde.
	private Edible_Base FindConsumable(bool liquid, string filter, out bool sealedSeen)
	{
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		Edible_Base firstAny = null;
		Edible_Base exact = null;
		Edible_Base sub = null;

		foreach (EntityAI ent : items)
		{
			Edible_Base edible = Edible_Base.Cast(ent);
			if (!edible)
				continue;
			if (IsDrinkItem(edible) != liquid)
				continue;
			if (liquid && !IsSafeDrink(edible))
				continue;
			if (!liquid && !IsSafeFood(edible))
				continue;
			// Verschluss VOR der Menge pruefen: verschlossene Konserven haben
			// keine echte Menge (BakedBeansCan taeuscht die Leiste nur per
			// GetQuantityNormalizedScripted vor, observe zeigt sie mit x0).
			// Der Mengenfilter davor liess sealedSeen nie true werden - eat
			// oeffnete keine Dose mehr (Viktor 24.10.: ganze Session Magen 0).
			if (IsSealedCan(edible))
			{
				sealedSeen = true;
				continue;
			}
			if (edible.GetQuantity() <= 0)
				continue;
			if (!edible.CanBeConsumed())
				continue;
			if (!firstAny)
				firstAny = edible;
			if (filter != "")
			{
				string t = edible.GetType();
				if (t == filter && !exact)
					exact = edible;
				else if (!sub && t.IndexOf(filter) > -1)
					sub = edible;
			}
		}

		// Mit Filter: exakter Treffer vor Teilstring, KEIN Fallback aufs erste
		// beliebige (sonst isst er irgendwas - genau der Bug eat(Pear)->Rice).
		// Ohne Filter: erstes Essbare wie bisher.
		if (filter != "")
		{
			if (exact)
				return exact;
			return sub;
		}
		return firstAny;
	}

	// Verschlossene Dose/Konserve der Kategorie oeffnen (Konserven nur mit
	// Werkzeug). ACHTUNG: Open() ERSETZT Konserven durch die "_Opened"-
	// Variante - die Rueckgabe taugt nur als Erfolgs-Marker, danach neu suchen.
	private bool OpenSealedConsumable(bool liquid, string filter)
	{
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		foreach (EntityAI ent : items)
		{
			Edible_Base edible = Edible_Base.Cast(ent);
			if (!edible)
				continue;
			if (IsDrinkItem(edible) != liquid)
				continue;
			if (!IsSealedCan(edible))
				continue;
			if (filter != "" && edible.GetType().IndexOf(filter) == -1)
				continue;
			if (!liquid && !HasCanOpeningTool())
				return false;

			// Open() ersetzt nur Items IN DER HAND (Spieler-Action) und
			// verpufft bei Cargo-Items der eAI - deshalb selbst in die
			// "_Opened"-Variante tauschen (gleiche Inventar-Position).
			string openedType = edible.GetType() + "_Opened";
			if (GetGame().ConfigIsExisting("CfgVehicles " + openedType))
				MiscGameplayFunctions.TurnItemIntoItem(edible, openedType, m_Npc);
			else
				edible.Open();
			return true;
		}
		return false;
	}

	// Liegt eine verschlossene Konserve der Kategorie (passend zum Filter) im
	// Inventar? Fuer eine ehrliche eat-Meldung statt "kein passendes Essbares".
	private bool HasSealedConsumable(bool liquid, string filter)
	{
		array<EntityAI> sealedItems = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, sealedItems);
		foreach (EntityAI sealedEnt : sealedItems)
		{
			Edible_Base sealedEdible = Edible_Base.Cast(sealedEnt);
			if (!sealedEdible)
				continue;
			if (IsDrinkItem(sealedEdible) != liquid)
				continue;
			if (!IsSealedCan(sealedEdible))
				continue;
			if (filter != "" && sealedEdible.GetType().IndexOf(filter) == -1)
				continue;
			return true;
		}
		return false;
	}

	private void CmdConsume(bool liquid, string filter)
	{
		if (!NpcReady())
			return;
		if (!CanSelfConsume())
			return;
		float stomachRoom = 1200.0;
		if (m_Npc.GetStomach())
			stomachRoom -= m_Npc.GetStomach().GetStomachVolume();
		if (stomachRoom < 50.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Magen voll - erst verdauen, nicht weiter essen oder trinken";
			return;
		}

		string opened = "";
		bool sealedSeen = false;
		Edible_Base best = FindConsumable(liquid, filter, sealedSeen);

		// Nichts Offenes da, aber Verschlossenes: erst oeffnen (die
		// Interaktion, die ein Spieler auch machen muss), dann neu suchen.
		if (!best && sealedSeen && OpenSealedConsumable(liquid, filter))
		{
			opened = "geoeffnet und ";
			bool dummy = false;
			best = FindConsumable(liquid, filter, dummy);
			if (!best)
			{
				// Open() ersetzt Konserven u.U. erst am Frame-Ende durch die
				// "_Opened"-Variante - dann ist sie jetzt noch nicht greifbar.
				// Das Oeffnen war trotzdem ein Erfolg.
				m_CmdStatus = "done";
				m_CmdDetail = "Konserve geoeffnet - nochmal eat zum Verzehren";
				return;
			}
		}

		if (!best)
		{
			m_CmdStatus = "failed";
			bool sealedMatch = false;
			if (!liquid && sealedSeen)
				sealedMatch = HasSealedConsumable(liquid, filter);
			if (filter != "" && sealedMatch && !HasCanOpeningTool())
				m_CmdDetail = "nur verschlossene Konserve (" + filter + ") - Dosenoeffner oder Messer noetig";
			else if (filter != "")
				m_CmdDetail = "kein passendes Essbares im Inventar (filter: " + filter + ")";
			else if (sealedSeen && !liquid)
				m_CmdDetail = "nur verschlossene Konserven - Dosenoeffner oder Messer noetig";
			else if (liquid)
				m_CmdDetail = "nichts Trinkbares im Inventar";
			else
				m_CmdDetail = "nichts Essbares im Inventar";
			return;
		}

		// Getraenkedose: das Aufreissen gehoert zur Handlung (die Engine
		// dieser DayZ-Version kennt fuer Dosen keinen Verschluss-Zustand)
		if (liquid && opened == "" && best.IsKindOf("SodaCan_ColorBase"))
			opened = "aufgemacht und ";

		float amount = best.GetQuantity();
		if (amount <= 0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Behaelter ist leer";
			return;
		}
		amount = Math.Min(amount, Math.Min(150.0, stomachRoom));

		string type = best.GetType();
		if (m_Npc.Consume(best, amount, EConsumeType.ITEM_SINGLE_TIME))
		{
			m_CmdStatus = "done";
			m_CmdDetail = opened + type + " (" + amount.ToString() + ")";
		}
		else
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Consume fehlgeschlagen: " + type;
		}
	}

	private void CmdEquipBest()
	{
		// Im Fahrzeug greift eAI_TakeItemToHands nicht: frueher 16 Retry-Ticks
		// bis "Hand blockiert?" (Birgit 24.10. auf dem Motorrad-Sozius)
		if (!NpcReadyOnFoot())
			return;

		m_Slinged = false;   // Waffe in der Hand = kein Schulter-Marsch mehr

		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		// Prioritaet: geladene Feuerwaffe > Nahkampfwaffe > leere Feuerwaffe.
		// Ruinierte Items blockieren eAI_TakeItemToHands ("Geisterwaffen")
		// und werden komplett uebersprungen.
		ItemBase bestLoaded = null;
		ItemBase bestMelee = null;
		ItemBase bestEmpty = null;

		foreach (EntityAI ent : items)
		{
			ItemBase item = ItemBase.Cast(ent);
			if (!item || item.IsRuined())
				continue;

			Weapon_Base weapon = Weapon_Base.Cast(ent);
			if (weapon)
			{
				if (weapon.Expansion_HasAmmo())
				{
					// Unter den geladenen dieselbe Wahl wie Expansion treffen:
					// eAI_WeaponSelection(aktuell, Vergleich) liefert true, wenn
					// Expansion die Vergleichswaffe nehmen wuerde (DPS, Handgun
					// nie statt Langwaffe, Einzellader nie statt Mehrlader;
					// eAIBase.c:3528-3626). Frueher gewann die ERSTE geladene in
					// PREORDER-Reihenfolge (Izh18 statt Izh43, Derringer statt
					// Flinte) - Expansion tauschte Sekunden spaeter per
					// TakeItemToHands.Guard zurueck und "Ausgeruestet: X" war
					// veraltet. Die Python-Tabelle tactics.WEAPON_TIERS bleibt nur
					// fuer die Loot-Bewertung zustaendig.
					if (!bestLoaded)
						bestLoaded = weapon;
					else if (m_Npc.eAI_WeaponSelection(bestLoaded, weapon))
						bestLoaded = weapon;
				}
				else if (!bestEmpty)
				{
					bestEmpty = weapon;
				}
				continue;
			}

			// Angebaute Bajonette (GetHierarchyParent = Waffe) ausschliessen: sie
			// lassen sich nicht eigenstaendig in die Hand nehmen. Sonst waehlt
			// equip_best das Bajonett statt der (leeren) Waffe und scheitert.
			if (!bestMelee && item.Expansion_IsMeleeWeapon() && !Weapon_Base.Cast(item.GetHierarchyParent()))
				bestMelee = item;
		}

		ItemBase best = bestLoaded;
		if (!best)
			best = bestMelee;
		if (!best)
			best = bestEmpty;

		if (!best)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "keine brauchbare Waffe im Inventar (ruinierte zaehlen nicht)";
			return;
		}

		string type = best.GetType();
		// NPC-Waffen sollen nicht klemmen: gewaehlte Waffe auf pristine setzen und
		// eine eventuelle Ladehemmung loesen (gelootete Waffen kommen oft beschaedigt).
		best.SetHealth01("", "Health", 1.0);
		Weapon_Base bestWpn = Weapon_Base.Cast(best);
		if (bestWpn && bestWpn.IsJammed())
			bestWpn.SetJammed(false);
		if (!EnsureHandsFree(best))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = HandsBlockedDetail();
			return;
		}
		m_Npc.eAI_TakeItemToHands(best, true);
		// NICHT sofort "done" melden: eAI_TakeItemToHands gibt true zurueck, sobald
		// die Aktion ANGENOMMEN ist - NICHT wenn die Waffe wirklich in der Hand
		// liegt (async, ein paar Frames spaeter, scheitert manchmal stillschweigend).
		// Sonst meldet equip_best "Ausgeruestet: X", waehrend der NPC noch den
		// Holzstab haelt (Konrad 2026-06-16; kostete Viktor davor das Leben).
		// UpdateEquipRetry verifiziert per Tick GetEntityInHands und meldet erst
		// dann "done" - oder "failed", wenn die Waffe nicht in die Hand kommt.
		m_EquipPendingItem = best;
		m_EquipPendingType = type;
		m_EquipPendingTries = 0;
		m_CmdDetail = type;
		m_CmdStatus = "running";
	}

	// Zusaetzliche Langwaffen (nicht in der Hand, keine Pistole, nicht ruiniert)
	// auf einen freien Schulter-/Melee-Slot haengen, solange Platz ist - sonst
	// bleiben sie unsichtbar im Cargo statt sichtbar geschultert.
	private void SlingSecondaryWeapons(ItemBase primaryInHands)
	{
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			Weapon_Base w = Weapon_Base.Cast(ent);
			if (!w || w == primaryInHands || w.IsRuined())
				continue;
			if (w.IsKindOf("Pistol_Base"))
				continue;
			// Schon an einem Koerper-Slot (geschultert)? Dann in Ruhe lassen.
			InventoryLocation il_cur = new InventoryLocation();
			if (w.GetInventory().GetCurrentInventoryLocation(il_cur) && il_cur.GetType() == InventoryLocationType.ATTACHMENT)
				continue;
			// TakeToBodySlot probiert die Schulter-/Melee-Slots der Waffe durch
			// und haengt sie an den ersten freien (oder tut nichts, wenn keiner frei).
			TakeToBodySlot(w);
		}
	}

	// Waffe in der Hand reinigen: auf pristine reparieren und Ladehemmung loesen.
	// Verbraucht eine Ladung WeaponCleaningKit aus dem Inventar, falls vorhanden.
	private void CmdCleanWeapon()
	{
		if (!NpcReady())
			return;

		Weapon_Base wpn = Weapon_Base.Cast(m_Npc.GetHumanInventory().GetEntityInHands());
		if (!wpn)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "keine Waffe in der Hand (erst equip_best)";
			return;
		}

		bool wasJammed = wpn.IsJammed();
		if (wasJammed)
			wpn.SetJammed(false);

		int levelBefore = wpn.GetHealthLevel();

		// WeaponCleaningKit suchen und (falls vorhanden) eine Ladung verbrauchen.
		ItemBase kit = null;
		array<EntityAI> kitItems = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, kitItems);
		foreach (EntityAI ent : kitItems)
		{
			if (ent && ent.IsInherited(WeaponCleaningKit) && !ent.IsDamageDestroyed())
			{
				kit = ItemBase.Cast(ent);
				break;
			}
		}

		wpn.SetHealth01("", "Health", 1.0);
		if (kit)
		{
			float q = kit.GetQuantity();
			if (q > 0)
				kit.SetQuantity(q - 1);
		}

		m_CmdStatus = "done";
		m_CmdDetail = wpn.GetType() + " gereinigt (Level " + levelBefore.ToString() + "->0)";
		if (wasJammed)
			m_CmdDetail = m_CmdDetail + ", Ladehemmung geloest";
		if (kit)
			m_CmdDetail = m_CmdDetail + ", Kit benutzt";
		else
			m_CmdDetail = m_CmdDetail + ", ohne Kit";
	}

	private ItemBase m_SgcRagGarment;
	private ItemBase m_SgcRagTool;
	private ref array<ItemBase> m_SgcRagResults;
	private float m_SgcRagToolHealth;
	private float m_SgcRagQuantity;
	private float m_SgcRagDeadline;
	private string m_SgcRagCommand;

	private bool SgcIsRagSource(ItemBase item)
	{
		if (!Clothing.Cast(item) || item.IsRuined() || item.GetHierarchyRootPlayer() != m_Npc || item.Expansion_IsInventoryLocked())
			return false;
		if (!CargoIsEmpty(item) || item.GetInventory().AttachmentCount() > 0 || item.ConfigGetFloat("ragQuantity") <= 0)
			return false;
		InventoryLocation location = new InventoryLocation();
		return item.GetInventory().GetCurrentInventoryLocation(location) && location.GetType() == InventoryLocationType.CARGO;
	}

	private void SgcCutSpareRags(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		m_CmdDetail = "Native rag crafting needs a spare empty garment and a usable tool";
		if (!SgcWorldSlot() || m_SgcRagResults || m_Npc.IsUnconscious() || m_Npc.m_eAI_IsFightingFSM || cmd.text == "" || cmd.target == "")
			return;
		ItemBase garment;
		ItemBase tool;
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		foreach (EntityAI entity : inventory)
		{
			ItemBase candidate = ItemBase.Cast(entity);
			if (!candidate || candidate.IsRuined() || candidate.GetHierarchyRootPlayer() != m_Npc || candidate.Expansion_IsInventoryLocked())
				continue;
			if (!tool && candidate.GetType() == cmd.target)
				tool = candidate;
			if (!garment && candidate.GetType() == cmd.text && SgcIsRagSource(candidate))
				garment = candidate;
		}
		CraftRag recipe = new CraftRag();
		if (!garment || !tool)
			return;
		if (!SgcHoldNativeActionItem(tool))
		{
			m_CmdDetail = "Cannot ready the cutting tool without dropping a held item";
			return;
		}
		if (!recipe.CheckRecipe(tool, garment, m_Npc))
			return;

		m_SgcRagGarment = garment;
		m_SgcRagTool = tool;
		m_SgcRagToolHealth = tool.GetHealth("", "");
		m_SgcRagQuantity = garment.ConfigGetFloat("ragQuantity");
		m_SgcRagDeadline = GetGame().GetTickTime() + 3.0;
		m_SgcRagCommand = cmd.id;
		m_SgcRagResults = m_Npc.IsuPerformGroundRecipe(recipe, tool, garment, "Rag");
		m_CmdStatus = "running";
		m_CmdDetail = "Waiting for native garment deletion";
	}

	private void SgcUpdateRagRecipe()
	{
		if (!m_SgcRagResults)
			return;
		// RecipeBase queues clothing deletion after creating the ground result.
		if (m_SgcRagGarment && GetGame().GetTickTime() < m_SgcRagDeadline)
			return;
		if (m_SgcRagGarment && !m_SgcRagGarment.IsSetForDeletion())
			SgcRemoveUnpaidRecipeOutput(m_SgcRagResults);
		if (m_CmdId == m_SgcRagCommand && m_CmdStatus == "running")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Native rag recipe outcome unconfirmed";
			if (!m_SgcRagGarment && m_SgcRagTool && m_SgcRagTool.GetHealth("", "") < m_SgcRagToolHealth && SgcGroundRecipeQuantity(m_SgcRagResults) == m_SgcRagQuantity)
			{
				m_CmdStatus = "done";
				m_CmdDetail = "Native rag recipe verified consumed garment, tool wear and ground rag quantity " + m_SgcRagQuantity.ToString();
			}
		}
		m_SgcRagGarment = null;
		m_SgcRagTool = null;
		m_SgcRagResults = null;
	}

	private float SgcGroundRecipeQuantity(array<ItemBase> results)
	{
		float quantity = 0;
		foreach (ItemBase result : results)
		{
			if (result && !result.IsRuined() && !result.GetHierarchyRootPlayer())
				quantity += result.GetQuantity();
		}
		return quantity;
	}

	private void SgcRemoveUnpaidRecipeOutput(array<ItemBase> results)
	{
		foreach (ItemBase result : results)
		{
			if (result && !result.GetHierarchyRootPlayer())
				GetGame().ObjectDelete(result);
		}
	}

	private string m_SgcResourceBoxType;
	private int m_SgcBoxesBefore;
	private float m_SgcOutputBefore;
	private string m_SgcBoxOutput;
	private int m_SgcBoxQuantity;
	private static ref map<string, float> s_SgcTreeClaims = new map<string, float>();
	private string m_SgcTreeKey;
	private Object m_SgcTimberSource;
	private ItemBase m_SgcTimberTool;
	private float m_SgcTimberStockBefore;
	private float m_SgcTimberToolHealth;
	private bool m_SgcHarvestFromPile;

	private bool SgcStowHeldItem()
	{
		ItemBase held = ItemBase.Cast(m_Npc.GetEntityInHands());
		if (!held)
			return !m_Npc.GetEntityInHands();
		InventoryLocation storage;
		if (held.Expansion_IsInventoryLocked() || !m_Npc.eAI_FindFreeInventoryLocationFor(held, 0, storage))
			return false;
		return m_Npc.eAI_TakeItemToLocation(held, storage) && !m_Npc.GetEntityInHands();
	}

	private bool SgcHoldNativeActionItem(ItemBase item)
	{
		if (m_Npc.GetEntityInHands() == item)
			return true;
		if (!SgcStowHeldItem())
			return false;
		InventoryLocation hands;
		if (!m_Npc.eAI_FindFreeInventoryLocationFor(item, FindInventoryLocationType.HANDS, hands))
			return false;
		return m_Npc.eAI_TakeItemToLocation(item, hands) && m_Npc.GetEntityInHands() == item;
	}

	private void SgcHarvestTimber(IsuCommand cmd, bool fromPile)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		m_CmdDetail = "Native timber harvesting requires an available registered survivor";
		if ((!SgcWorldSlot() && m_Id != "viktor" && m_Id != "hanna") || m_Npc.IsUnconscious() || m_Npc.m_eAI_IsFightingFSM || m_Npc.Expansion_IsInSafeZone())
			return;
		eAIActionManager manager = eAIActionManager.Cast(m_Npc.GetActionManager());
		ActionBase action = ActionManagerBase.GetAction(ActionMineTree);
		if (fromPile)
			action = ActionManagerBase.GetAction(ActionSawPlanks);
		if (!action || !manager || manager.GetRunningAction())
			return;

		ItemBase tool;
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		foreach (EntityAI entity : inventory)
		{
			ItemBase candidateTool = ItemBase.Cast(entity);
			if (!candidateTool || candidateTool.IsRuined() || candidateTool.Expansion_IsInventoryLocked() || candidateTool.GetHierarchyRootPlayer() != m_Npc)
				continue;
			if (fromPile && candidateTool.GetType() != "Hacksaw" && candidateTool.GetType() != "HandSaw")
				continue;
			if (!fromPile && !WoodAxe.Cast(candidateTool) && !Hatchet.Cast(candidateTool) && !FirefighterAxe.Cast(candidateTool))
				continue;
			tool = candidateTool;
			break;
		}
		m_CmdDetail = "Native timber harvesting needs a suitable owned axe or saw";
		if (!tool)
			return;

		vector origin = m_Npc.GetPosition();
		array<Object> candidates = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		if (fromPile)
			GetGame().GetObjectsAtPosition3D(origin, 2.5, candidates, cargos);
		else
			GetGame().GetObjectsAtPosition(origin, UAMaxDistances.SMALL, candidates, cargos);
		m_CmdDetail = "No reachable unclaimed timber source with confirmed stock";
		foreach (Object object : candidates)
		{
			if (!object)
				continue;
			vector sourcePosition = object.GetPosition();
			if ((cmd.x != 0 || cmd.z != 0) && Dist2D(sourcePosition, Vector(cmd.x, 0, cmd.z)) > 0.45)
				continue;
			string key = sourcePosition.ToString();
			float now = GetGame().GetTickTime();
			float claimedUntil;
			if (s_SgcTreeClaims.Find(key, claimedUntil) && claimedUntil > now)
				continue;
			float stock;
			if (fromPile)
			{
				PileOfWoodenPlanks pile = PileOfWoodenPlanks.Cast(object);
				if (!pile || pile.GetQuantity() < 6)
					continue;
				stock = pile.GetQuantity();
			}
			else
			{
				WoodBase tree = WoodBase.Cast(object);
				if (!tree || !tree.IsTree() || !tree.IsCuttable() || tree.IsDamageDestroyed())
					continue;
				// Map trees report the model origin, which can be far above the base of the trunk.
				sourcePosition[1] = GetGame().SurfaceY(sourcePosition[0], sourcePosition[2]);
				if (vector.Distance(origin, sourcePosition) > UAMaxDistances.SMALL)
					continue;
				vector hitPosition;
				vector hitNormal;
				int hitComponent;
				set<Object> hits = new set<Object>();
				if (DayZPhysics.RaycastRV(origin + "0 1.1 0", sourcePosition + "0 1 0", hitPosition, hitNormal, hitComponent, hits, null, m_Npc, false, false, ObjIntersectFire))
				{
					if (hits.Count() == 0 || hits.Get(0) != tree)
						continue;
				}
				map<string, int> nativeOutputs = new map<string, int>();
				int logsPerCut;
				tree.GetMaterialAndQuantityMapEx(tool, nativeOutputs, EHarvestType.NORMAL);
				if (!nativeOutputs.Find("WoodenLog", logsPerCut) || logsPerCut <= 0)
					continue;
				stock = tree.GetHealth("", "");
			}
			ActionTarget target = new ActionTarget(object, null, -1, sourcePosition, vector.Distance(origin, sourcePosition));
			if (!SgcHoldNativeActionItem(tool) || !action.Can(m_Npc, target, tool))
			{
				m_CmdDetail = "Could not ready the tool or native harvesting denied the target";
				continue;
			}
			bool hasScope;
			if (fromPile)
				hasScope = m_Npc.IsuBeginPlankPileHarvest();
			else
				hasScope = m_Npc.IsuBeginTreeHarvest(object);
			if (!hasScope)
			{
				m_CmdDetail = "A native resource action is already using the survivor's output scope";
				return;
			}
			s_SgcTreeClaims.Set(key, now + 60.0);
			m_SgcTreeKey = key;
			m_SgcTimberSource = object;
			m_SgcTimberTool = tool;
			m_SgcTimberStockBefore = stock;
			m_SgcTimberToolHealth = tool.GetHealth("", "");
			m_SgcHarvestFromPile = fromPile;
			m_CmdStartTime = now;
			m_CmdStatus = "running";
			m_CmdDetail = "Using the native action on a real timber source";
			manager.PerformActionStart(action, target, tool);
			return;
		}
	}

	private void SgcUpdateHarvestTimber()
	{
		if (m_Npc && m_Npc.IsAlive())
		{
			eAIActionManager manager = eAIActionManager.Cast(m_Npc.GetActionManager());
			ActionBase runningAction;
			if (manager)
				runningAction = manager.GetRunningAction();
			bool harvesting = ActionMineTree.Cast(runningAction) != null || ActionSawPlanks.Cast(runningAction) != null;
			float elapsed = GetGame().GetTickTime() - m_CmdStartTime;
			float remainingStock;
			if (m_SgcTimberSource)
				remainingStock = m_SgcTimberSource.GetHealth("", "");
			if (m_SgcHarvestFromPile)
			{
				PileOfWoodenPlanks pile = PileOfWoodenPlanks.Cast(m_SgcTimberSource);
				remainingStock = 0;
				if (pile)
					remainingStock = pile.GetQuantity();
			}
			float stockUsed = m_SgcTimberStockBefore - remainingStock;
			bool cutFromPile = m_SgcHarvestFromPile && stockUsed >= 3.0;
			if (harvesting && (cutFromPile || elapsed > 40.0 || m_Npc.m_eAI_IsFightingFSM || m_Npc.IsUnconscious()))
				manager.Interrupt();
			if (elapsed < 2.0 || (harvesting && elapsed <= 55.0))
				return;
			if (!harvesting)
				s_SgcTreeClaims.Remove(m_SgcTreeKey);
			bool toolWorn = m_SgcTimberTool && m_SgcTimberTool.GetHealth("", "") < m_SgcTimberToolHealth;
			if (!harvesting && m_SgcHarvestFromPile)
			{
				array<ItemBase> results = m_Npc.IsuEndPlankPileHarvest();
				float planks = SgcGroundRecipeQuantity(results);
				if (toolWorn && stockUsed >= 3.0 && planks == stockUsed)
				{
					m_CmdStatus = "done";
					m_CmdDetail = "Native plank pile sawed " + planks.ToString() + " planks with matching stock loss and tool wear";
					return;
				}
			}
			if (!harvesting && !m_SgcHarvestFromPile)
			{
				array<ItemBase> logs = m_Npc.IsuEndTreeHarvest();
				float logsProduced;
				if (logs)
					logsProduced = SgcGroundRecipeQuantity(logs);
				if (toolWorn && stockUsed > 0 && logsProduced > 0)
				{
					m_CmdStatus = "done";
					m_CmdDetail = "Native harvest verified source use, tool wear and new ground WoodenLog x" + logsProduced.ToString();
					return;
				}
			}
		}
		if (m_Npc)
		{
			if (m_SgcHarvestFromPile)
				m_Npc.IsuEndPlankPileHarvest();
			else
				m_Npc.IsuEndTreeHarvest();
		}
		m_CmdStatus = "failed";
		m_CmdDetail = "Native timber harvest outcome unconfirmed; inspect the material source and actual output";
	}

	private void SgcMeasureOwnedInventory(string countedType, string quantityType, out int count, out float quantity)
	{
		count = 0;
		quantity = 0;
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		foreach (EntityAI entity : inventory)
		{
			ItemBase item = ItemBase.Cast(entity);
			if (!item || item.GetHierarchyRootPlayer() != m_Npc)
				continue;
			if (item.GetType() == countedType)
				count++;
			if (item.GetType() == quantityType)
			{
				Magazine pile = Magazine.Cast(item);
				if (pile)
					quantity += pile.GetAmmoCount();
				else
					quantity += item.GetQuantity();
			}
		}
	}

	private void SgcUnpackResourceBox(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		m_CmdDetail = "Native unpack needs an available survivor and a supported box";
		if (m_Npc.IsUnconscious() || m_Npc.m_eAI_IsFightingFSM || (cmd.text != "NailBox" && cmd.text.IndexOf("AmmoBox") != 0))
			return;

		ItemBase selectedBox;
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		foreach (EntityAI entity : inventory)
		{
			ItemBase item = ItemBase.Cast(entity);
			if (item && item.GetType() == cmd.text && !item.IsRuined() && !item.Expansion_IsInventoryLocked() && item.GetHierarchyRootPlayer() == m_Npc)
			{
				selectedBox = item;
				break;
			}
		}
		if (!selectedBox)
			return;
		string resources = "CfgVehicles " + cmd.text + " Resources";
		if (!GetGame().ConfigIsExisting(resources))
		{
			m_CmdDetail = "Installed box has no resource configuration";
			return;
		}
		string output;
		int quantity;
		for (int i = 0; i < GetGame().ConfigGetChildrenCount(resources); i++)
		{
			GetGame().ConfigGetChildName(resources, i, output);
			quantity = GetGame().ConfigGetInt(resources + " " + output + " value");
			if (quantity > 0)
				break;
		}
		if (quantity <= 0 || (cmd.text == "NailBox" && output != "Nail") || (cmd.text != "NailBox" && output.IndexOf("Ammo_") != 0))
		{
			m_CmdDetail = "Installed item configuration has no supported primary output";
			return;
		}

		ActionBase action = ActionManagerBase.GetAction(ActionUnpackBox);
		eAIActionManager manager = eAIActionManager.Cast(m_Npc.GetActionManager());
		ActionTarget target = new ActionTarget(null, null, -1, vector.Zero, -1.0);
		if (!action || !manager || manager.GetRunningAction())
			return;
		if (!SgcHoldNativeActionItem(selectedBox) || !action.Can(m_Npc, target, selectedBox))
			return;

		m_SgcResourceBoxType = cmd.text;
		m_SgcBoxOutput = output;
		m_SgcBoxQuantity = quantity;
		SgcMeasureOwnedInventory(m_SgcResourceBoxType, m_SgcBoxOutput, m_SgcBoxesBefore, m_SgcOutputBefore);
		m_CmdStartTime = GetGame().GetTickTime();
		m_CmdStatus = "running";
		m_CmdDetail = "Opening the owned box with the native action";
		manager.PerformActionStart(action, target, selectedBox);
	}

	private void SgcUpdateResourceBox()
	{
		if (!m_Npc || !m_Npc.IsAlive() || GetGame().GetTickTime() - m_CmdStartTime > 15.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Native unpack outcome unconfirmed; inspect actual inventory before retry";
			return;
		}
		int boxes;
		float quantity;
		SgcMeasureOwnedInventory(m_SgcResourceBoxType, m_SgcBoxOutput, boxes, quantity);
		if (m_SgcBoxesBefore - boxes != 1 || quantity - m_SgcOutputBefore != m_SgcBoxQuantity)
			return;
		m_CmdStatus = "done";
		m_CmdDetail = "Native unpack verified " + m_SgcBoxOutput + " x" + m_SgcBoxQuantity.ToString();
	}

	// Legacy conversion for callers that still use unpack_ammo.
	private void CmdUnpackAmmo(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		ItemBase box = null;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			ItemBase it = ItemBase.Cast(ent);
			if (!it)
				continue;
			string t = it.GetType();
			if (!t.Contains("AmmoBox"))
				continue;
			if (cmd.text != "" && t != cmd.text)
				continue;
			box = it;
			break;
		}

		if (!box)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "keine AmmoBox im Inventar";
			return;
		}

		string boxType = box.GetType();
		string resPath = "CfgVehicles " + boxType + " Resources";
		if (!GetGame().ConfigIsExisting(resPath) || GetGame().ConfigGetChildrenCount(resPath) == 0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Inhalt definiert fuer " + boxType;
			return;
		}

		string childName = "";
		GetGame().ConfigGetChildName(resPath, 0, childName);
		int itemCount = GetGame().ConfigGetInt(resPath + " " + childName + " value");

		string where = "Inventar";
		EntityAI created = m_Npc.GetInventory().CreateInInventory(childName);
		if (!created)
		{
			created = EntityAI.Cast(GetGame().CreateObjectEx(childName, m_Npc.GetPosition(), ECE_PLACE_ON_SURFACE));
			where = "Boden (Inventar voll)";
		}
		if (created)
		{
			Magazine pile = Magazine.Cast(created);
			if (pile)
				pile.ServerSetAmmoCount(itemCount);
			else
			{
				ItemBase ib = ItemBase.Cast(created);
				if (ib)
					ib.SetQuantity(itemCount);
			}
		}

		GetGame().ObjectDelete(box);

		m_CmdStatus = "done";
		m_CmdDetail = boxType + " entpackt: " + childName + " x" + itemCount.ToString() + " (" + where + ")";
	}

	// Munition umladen: lose Ammo-Stapel -> passende Magazine (auch das in der
	// Waffe steckende) und das interne Magazin der Waffe. Ergaenzt unpack_ammo
	// zur Kette Kiste -> Stapel -> reload -> volles Magazin; den Magazin-
	// WECHSEL im Gefecht macht die eAI selbst, sobald ein gefuelltes Magazin
	// im Inventar liegt. Vereinfachtes Server-Umladen ohne Animation - bewusst
	// (wie die Infusion): Frust vermeiden statt Realismus zelebrieren.
	private void CmdReload(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		// Kandidaten: Wunschwaffe (cmd.text), sonst Hand zuerst und danach
		// jede andere Feuerwaffe im Inventar. Bis 08.09.2026 wurde NUR die
		// Handwaffe probiert (Igor: MP5K aufgehoben, Mosin in der Hand, reload
		// scheiterte mit "Munition passt nicht zur Mosin9130").
		array<Weapon_Base> cands = new array<Weapon_Base>();
		Weapon_Base hand = Weapon_Base.Cast(m_Npc.GetHumanInventory().GetEntityInHands());
		string want = cmd.text;
		if (want != "")
		{
			foreach (EntityAI wantEnt : items)
			{
				Weapon_Base wantWpn = Weapon_Base.Cast(wantEnt);
				if (wantWpn && wantWpn.GetType() == want)
				{
					cands.Insert(wantWpn);
					break;
				}
			}
			if (cands.Count() == 0)
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "Feuerwaffe nicht im Inventar: " + want;
				return;
			}
		}
		else
		{
			if (hand && !hand.IsRuined())
				cands.Insert(hand);
			foreach (EntityAI went : items)
			{
				Weapon_Base cand = Weapon_Base.Cast(went);
				if (cand && !cand.IsRuined() && cand != hand)
					cands.Insert(cand);
			}
		}
		if (cands.Count() == 0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "keine Feuerwaffe (Hand/Inventar) zum Nachladen";
			return;
		}

		// Lose Munitionsstapel (Ammo_*; AmmoBox erst per unpack_ammo oeffnen)
		array<Magazine> piles = new array<Magazine>();
		foreach (EntityAI pent : items)
		{
			Magazine pmag = Magazine.Cast(pent);
			if (!pmag)
				continue;
			string pt = pmag.GetType();
			if (pt.IndexOf("Ammo") != 0)
				continue;
			if (pt.IndexOf("AmmoBox") == 0)
				continue;
			if (pmag.GetAmmoCount() <= 0)
				continue;
			piles.Insert(pmag);
		}
		if (piles.Count() == 0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "keine lose Munition im Inventar (AmmoBox erst mit unpack_ammo oeffnen; Magazine wechselt der Kampf selbst)";
			return;
		}

		// Waffen, deren eigene FSM gerade laedt/repetiert (Expansion laedt im
		// Kampf selbst nach), NICHT anfassen: ReloadWeaponFromPiles setzt am
		// Ende per RandomizeFSMState den Zustand hart zurueck und brach damit
		// einen laufenden Kammer-Vorgang ab (6 von 12 reload-done am 24.10.
		// mit NULL m_player in ChamberMultiBullet/WeaponChambering.OnExit).
		string busy = "";
		string reasons = "";
		foreach (Weapon_Base w : cands)
		{
			if (IsWeaponBusy(w))
			{
				if (busy != "")
					busy = busy + ", ";
				busy = busy + w.GetType();
				continue;
			}
			string note = "";
			int loaded = ReloadWeaponFromPiles(w, items, piles, note);
			if (loaded > 0)
			{
				m_CmdStatus = "done";
				m_CmdDetail = note;
				if (busy != "")
					m_CmdDetail = m_CmdDetail + "; " + busy + " laedt gerade selbst nach (nicht angefasst)";
				return;
			}
			if (reasons != "")
				reasons = reasons + "; ";
			reasons = reasons + note;
		}
		m_CmdStatus = "failed";
		if (busy != "" && reasons == "")
			m_CmdDetail = "Waffe laedt gerade selbst nach: " + busy + " - das ist kein Munitionsproblem, in 3 s erneut reload";
		else if (busy != "")
			m_CmdDetail = "nichts umgeladen: " + reasons + "; " + busy + " laedt gerade selbst nach - in 3 s erneut reload";
		else
			m_CmdDetail = "nichts umgeladen: " + reasons;
	}

	// Waffen-FSM mitten in einem eigenen Vorgang (Laden/Kammern/Repetieren)?
	// IsIdle = FSM laeuft UND stabiler Zustand (vanilla weapon_base.c:286,
	// weaponstablestate.c:95) - gilt auch fuer Waffen im Cargo. Fuer die
	// Handwaffe zusaetzlich der laufende WeaponManager (weaponmanager.c:874).
	private bool IsWeaponBusy(Weapon_Base w)
	{
		if (!w.IsIdle())
			return true;
		if (w == m_Npc.GetHumanInventory().GetEntityInHands())
		{
			WeaponManager wm = m_Npc.GetWeaponManager();
			if (wm && wm.IsRunning())
				return true;
		}
		return false;
	}

	// EINE Waffe aus losen Stapeln befuellen. Phase A: Magazine (lose und
	// gesteckte), Phase B: internes Magazin (Mosin/SKS/Repetierflinten),
	// Phase C: Kammer(n) direkt. Phase C fehlte bis 08.09.2026 - Einzellader
	// (Izh18, Izh18Shotgun, Flaregun: RifleSingleShot_Base, KEIN internes
	// Magazin) wurden nie geladen, obwohl 12ga im Rucksack lag; Viktor lief
	// eine ganze Session mit einem Schuss. Liefert die Zahl geladener Schuss.
	private int ReloadWeaponFromPiles(Weapon_Base wpn, array<EntityAI> items, array<Magazine> piles, out string note)
	{
		string wtype = wpn.GetType();
		note = "";

		// Nie in einen laufenden eigenen Lade-/Kammer-Vorgang greifen (CmdReload
		// filtert das schon vorher, hier nur als Absicherung fuer andere Aufrufer)
		if (!wpn.IsIdle())
		{
			note = wtype + " laedt gerade selbst nach";
			return 0;
		}

		// FSM-Zustand an den echten Kammer-/Magazinzustand angleichen, bevor wir
		// laden (vanilla weapon_base.c:1086 -> weaponfsm.c:453, repariert nur
		// stabile Zustaende; Vanilla ruft es selbst bei OnInventoryEnter).
		// Script-Log 24.10. 19:03:19: "ChamberFiredRepair - DoubleBarrelLoaded-
		// Loaded - state: 0 != weapon: 1" - mit so einem Desync nahm die Izh43
		// keine Patrone an und reload meldete "passt zu keiner Waffe".
		wpn.ValidateAndRepair();

		// Diagnose fuer den Fehlschlag: gab es freien Platz, gab es passende
		// Munition, hat eine Kammer verweigert? Frueher pauschal "passt zu
		// keiner Waffe oder alles ist schon voll" - Viktor schloss daraus, seine
		// Izh43 sei einlaeufig und der Schrot passe nicht.
		bool hadSpace = false;
		bool hadFit = false;
		bool foundMag = false;
		string chamberDiag = "";

		// Phase A: kompatible Magazine der Waffe fuellen (loses UND gestecktes)
		TStringArray wmags = new TStringArray();
		GetGame().ConfigGetTextArray("CfgWeapons " + wtype + " magazines", wmags);
		int loadedMag = 0;
		string magName = "";
		if (piles.Count() > 0 && wmags.Count() > 0)
		{
			foreach (EntityAI ment : items)
			{
				Magazine mg = Magazine.Cast(ment);
				if (!mg)
					continue;
				string mt = mg.GetType();
				if (mt.IndexOf("Mag_") != 0)
					continue;
				bool fits = false;
				foreach (string wm : wmags)
				{
					if (wm == mt)
						fits = true;
				}
				if (!fits)
					continue;
				foundMag = true;
				int space = mg.GetAmmoMax() - mg.GetAmmoCount();
				if (space <= 0)
					continue;
				hadSpace = true;
				TStringArray accepts = new TStringArray();
				mg.ConfigGetTextArray("ammoItems", accepts);
				foreach (Magazine pile : piles)
				{
					if (space <= 0)
						break;
					if (!pile || pile.GetAmmoCount() <= 0)
						continue;
					string pt2 = pile.GetType();
					bool ok = false;
					foreach (string acc : accepts)
					{
						if (acc == pt2)
							ok = true;
					}
					if (!ok)
						continue;
					hadFit = true;
					int take = space;
					if (pile.GetAmmoCount() < take)
						take = pile.GetAmmoCount();
					mg.ServerSetAmmoCount(mg.GetAmmoCount() + take);
					pile.ServerSetAmmoCount(pile.GetAmmoCount() - take);
					space -= take;
					loadedMag += take;
					magName = mt;
					if (pile.GetAmmoCount() <= 0)
						GetGame().ObjectDelete(pile);
				}
			}
		}

		// Phase B: internes Magazin der Waffe direkt befuellen (Mosin/SKS/
		// Flinten). chamberableFrom nennt die akzeptierten Ammo-Stapel.
		int loadedInt = 0;
		if (wpn.HasInternalMagazine(-1))
		{
			TStringArray chAmmo = new TStringArray();
			GetGame().ConfigGetTextArray("CfgWeapons " + wtype + " chamberableFrom", chAmmo);
			int spaceInt = wpn.GetInternalMagazineMaxCartridgeCount(0) - wpn.GetInternalMagazineCartridgeCount(0);
			if (spaceInt > 0)
				hadSpace = true;
			foreach (Magazine pile2 : piles)
			{
				if (spaceInt <= 0)
					break;
				if (!pile2 || pile2.GetAmmoCount() <= 0)
					continue;
				string pt3 = pile2.GetType();
				bool okc = false;
				foreach (string ca : chAmmo)
				{
					if (ca == pt3)
						okc = true;
				}
				if (!okc)
					continue;
				hadFit = true;
				string bullet = "";
				if (!AmmoTypesAPI.MagazineTypeToAmmoType(pt3, bullet))
					continue;
				while (spaceInt > 0 && pile2.GetAmmoCount() > 0)
				{
					if (!wpn.PushCartridgeToInternalMagazine(0, 0.0, bullet))
						break;
					pile2.ServerSetAmmoCount(pile2.GetAmmoCount() - 1);
					spaceInt = spaceInt - 1;
					loadedInt++;
				}
				// Leere Kammer gleich mitfuellen, solange der Stapel reicht
				if (wpn.IsChamberEmpty(0) && pile2.GetAmmoCount() > 0)
				{
					if (wpn.PushCartridgeToChamber(0, 0.0, bullet))
					{
						pile2.ServerSetAmmoCount(pile2.GetAmmoCount() - 1);
						loadedInt++;
					}
				}
				if (pile2.GetAmmoCount() <= 0)
					GetGame().ObjectDelete(pile2);
			}
		}

		// Phase C: Kammer(n) direkt befuellen (Einzellader / Doppelflinten).
		// Abgefeuerte Huelse zuerst auswerfen, sonst bleibt die Kammer "voll".
		int loadedCh = 0;
		TStringArray chAmmo2 = new TStringArray();
		GetGame().ConfigGetTextArray("CfgWeapons " + wtype + " chamberableFrom", chAmmo2);
		int muzzles = wpn.GetMuzzleCount();
		bool pushRefused = false;
		int barrelNo = 0;
		for (int mi = 0; mi < muzzles; mi++)
		{
			barrelNo = mi + 1;
			if (wpn.IsChamberFiredOut(mi))
			{
				float spentDmg;
				string spentType;
				wpn.EjectCartridge(mi, spentDmg, spentType);
				if (wpn.IsChamberFiredOut(mi))
					chamberDiag = chamberDiag + "Lauf " + barrelNo.ToString() + ": Huelse klemmt; ";
			}
			if (!wpn.IsChamberEmpty(mi))
				continue;
			hadSpace = true;
			pushRefused = false;
			foreach (Magazine pile3 : piles)
			{
				if (!pile3 || pile3.GetAmmoCount() <= 0)
					continue;
				string pt4 = pile3.GetType();
				bool okc2 = false;
				foreach (string ca2 : chAmmo2)
				{
					if (ca2 == pt4)
						okc2 = true;
				}
				if (!okc2)
					continue;
				hadFit = true;
				string bullet2 = "";
				if (!AmmoTypesAPI.MagazineTypeToAmmoType(pt4, bullet2))
					continue;
				if (!wpn.PushCartridgeToChamber(mi, 0.0, bullet2))
				{
					pushRefused = true;
					continue;
				}
				pushRefused = false;
				pile3.ServerSetAmmoCount(pile3.GetAmmoCount() - 1);
				loadedCh++;
				if (pile3.GetAmmoCount() <= 0)
					GetGame().ObjectDelete(pile3);
				break;
			}
			if (pushRefused)
				chamberDiag = chamberDiag + "Lauf " + barrelNo.ToString() + ": Kammer nimmt keine Patrone; ";
		}

		int total = loadedMag + loadedInt + loadedCh;
		if (total == 0)
		{
			// Konkreten Grund nennen statt der alten Pauschalmeldung
			string acceptList = "";
			int acceptShown = 0;
			foreach (string accName : chAmmo2)
			{
				if (acceptShown >= 3)
					break;
				if (acceptList != "")
					acceptList = acceptList + ", ";
				acceptList = acceptList + accName;
				acceptShown++;
			}
			if (chamberDiag != "")
				note = wtype + ": " + chamberDiag.Trim();
			else if (!hadSpace && wmags.Count() > 0 && !foundMag && !wpn.HasInternalMagazine(-1))
				note = wtype + ": kein passendes Magazin zum Befuellen dabei (Patronen in die Kammer nur bei leerer Kammer)";
			else if (!hadSpace)
				note = wtype + ": schon voll geladen";
			else if (!hadFit)
				note = wtype + ": keine passende lose Munition dabei (nimmt: " + acceptList + ")";
			else
				note = wtype + ": Munition passt, wurde aber nicht angenommen";
			return 0;
		}

		// FSM/Netz-Zustand an den neuen Munitionsstand angleichen (Muster
		// SpawnAttachedMagazine), sonst glitcht die Waffe beim Feuern. Nur im
		// stabilen Zustand - RandomizeFSMState terminiert den aktuellen Zustand
		// ohne Event (NULL m_player in ChamberMultiBullet.OnExit, 24.10.).
		if (wpn.IsIdle())
			wpn.RandomizeFSMState();
		wpn.Synchronize();

		if (loadedMag > 0)
			note = loadedMag.ToString() + " Schuss in " + magName;
		if (loadedInt > 0)
		{
			if (note != "")
				note = note + ", ";
			note = note + loadedInt.ToString() + " Schuss ins interne Magazin";
		}
		if (loadedCh > 0)
		{
			if (note != "")
				note = note + ", ";
			note = note + loadedCh.ToString() + " Schuss in die Kammer";
		}
		note = wtype + ": " + note;
		return total;
	}

	// Hand freiraeumen, bevor eine Waffe gezogen wird: eAI_TakeItemToHands
	// bricht bei belegter Hand hart ab (Ursache vieler "fehlgeschlagen"-
	// Schleifen). Das Hand-Item wandert per eAI_TakeItemToInventory auf einen
	// freien Slot (Waffen auf Schulter/Ruecken, Rest ins Cargo; die eAI prueft
	// dabei schon Attachment-Slots, eAIBase.c:10475-10551).
	// Seit 24.10.2026: FEUERWAFFEN werden nie mehr stumm abgeworfen (Konrads
	// CZ75 lag 8 m weg, Viktors Makarov war "verschluckt", Birgits Izh43 ging
	// auf dem Motorrad verloren) - dann false, der Aufrufer meldet "kein Platz
	// fuer <Typ>". Andere Hand-Items werden wie bisher abgelegt, der Typ steht
	// in m_LastHandDrop und landet im Ergebnis ("vorher abgelegt: <Typ>").
	// Im Fahrzeug wird nichts abgeworfen. ServerSwapEntities bewusst NICHT
	// (an eAI ungetestet, Hand-Anim-Zustaende).
	private bool EnsureHandsFree(ItemBase keep)
	{
		if (!m_Npc)
			return true;
		ItemBase inHands = ItemBase.Cast(m_Npc.GetHumanInventory().GetEntityInHands());
		if (!inHands || inHands == keep)
			return true;
		if (m_Npc.eAI_TakeItemToInventory(inHands, false))
			return true;
		string handType = inHands.GetType();
		if (m_Npc.IsInTransport())
		{
			m_HandsBlockedType = handType;
			return false;
		}
		if (Weapon_Base.Cast(inHands))
		{
			m_HandsBlockedType = handType;
			return false;
		}
		m_LastHandDrop = handType;
		m_Npc.eAI_DropItem(inHands, true);
		Print("[IsuSurvivor] " + m_NpcName + ": Hand-Item abgelegt (kein Platz im Inventar): " + handType);
		return true;
	}

	// Fehlertext, wenn EnsureHandsFree die Hand nicht frei bekam
	private string HandsBlockedDetail()
	{
		if (m_Npc && m_Npc.IsInTransport())
			return "du sitzt in einem Fahrzeug - Waffe ziehen erst nach vehicle_exit";
		return "kein Platz fuer " + m_HandsBlockedType + " (in der Hand) im Inventar - Feuerwaffen werden nicht abgeworfen; erst Ballast ablegen (drop) oder Platz schaffen, dann erneut";
	}

	// equip-Ergebnis um ein abgelegtes Hand-Item ergaenzen, damit das Gehirn
	// es per pickup zurueckholen kann
	private void AppendHandDropNote()
	{
		if (m_LastHandDrop != "")
			m_CmdDetail = m_CmdDetail + "; vorher abgelegt: " + m_LastHandDrop;
	}

	private bool TakeToBodySlot(ItemBase item)
	{
		// Dem eAI-Loot-Pfad nachgebaut (eAI_TakeItemToInventoryImpl,
		// IsClothing-Zweig). Die Slot-IDs kommen vom ITEM selbst
		// (GetSlotIdCount/GetSlotId) - das String-Mapping via CfgSlots
		// kennt etliche Koerper-Slots nicht ("Headgear" usw.).
		m_WearDiag = "";

		int n = item.GetInventory().GetSlotIdCount();
		if (n == 0)
		{
			m_WearDiag = "Item hat keine Attachment-Slots";
			return false;
		}

		for (int i = 0; i < n; i++)
		{
			int slotId = item.GetInventory().GetSlotId(i);
			string slotName = InventorySlots.GetSlotName(slotId);

			if (!m_Npc.GetInventory().HasAttachmentSlot(slotId))
			{
				m_WearDiag = m_WearDiag + slotName + ":kein-Koerperslot ";
				continue;
			}
			EntityAI worn = m_Npc.GetInventory().FindAttachment(slotId);
			if (worn)
			{
				m_WearDiag = m_WearDiag + slotName + ":belegt(" + worn.GetType() + ") ";
				continue;
			}

			InventoryLocation il_dst = new InventoryLocation();
			il_dst.SetAttachment(m_Npc, item, slotId);
			if (m_Npc.eAI_TakeItemToLocation(item, il_dst))
				return true;
			m_WearDiag = m_WearDiag + slotName + ":move-fehlgeschlagen ";
		}
		return false;
	}

	// Welches getragene Stueck blockiert die Koerper-Slots des neuen Items?
	// Slot-IDs kommen vom Item selbst (kein CfgSlots-String-Mapping).
	private ItemBase FindBlockingAttachment(ItemBase wanted)
	{
		// (1) Bisheriger Weg ueber die Slot-IDs des Items - deckt Kleidung/Headgear.
		int n = wanted.GetInventory().GetSlotIdCount();
		for (int i = 0; i < n; i++)
		{
			int slotId = wanted.GetInventory().GetSlotId(i);
			if (!m_Npc.GetInventory().HasAttachmentSlot(slotId))
				continue;
			ItemBase worn = ItemBase.Cast(m_Npc.GetInventory().FindAttachment(slotId));
			if (worn && worn != wanted)
				return worn;
		}
		// (2) Ergaenzung ueber die CONFIG-Body-Slots (inventorySlot[]) + Slot-Name.
		// Noetig fuer RUCKSAECKE: deren GetInventory().GetSlotId() liefert die
		// Innentaschen, NICHT den "Back"-Body-Slot - darum wurde ein getragener
		// Rucksack bisher nie als Blocker erkannt (wear AssaultBag scheiterte mit
		// "nichts zum Tauschen gefunden"). FindAttachmentBySlotName loest den
		// getragenen Slot zuverlaessig auf (DayZ-Standard, vgl. eAIBase).
		TStringArray cfgSlots = new TStringArray();
		wanted.ConfigGetTextArray("inventorySlot", cfgSlots);
		foreach (string slotName : cfgSlots)
		{
			ItemBase wornCfg = ItemBase.Cast(m_Npc.FindAttachmentBySlotName(slotName));
			if (wornCfg && wornCfg != wanted)
				return wornCfg;
		}
		return null;
	}

	// Kleidungsstueck anziehen - aus dem Inventar oder direkt vom Boden
	// (10 m; nach pickup mit vollen Slots faellt Kleidung dorthin zurueck,
	// pickup meldet trotzdem done). Belegte Slots werden GETAUSCHT: das
	// alte Stueck landet am Boden.
	// True, wenn das Item keinen Cargo-Inhalt hat (zum gefahrlosen Ausziehen/
	// Fallenlassen ohne Inhaltsverlust).
	private bool CargoIsEmpty(EntityAI item)
	{
		if (!item || !item.GetInventory())
			return true;
		CargoBase cargo = item.GetInventory().GetCargo();
		if (!cargo)
			return true;
		return cargo.GetItemCount() == 0;
	}

	// Naechsten eigenstaendigen Container am Boden (Zelt/Kiste/Fass/Rucksack)
	// im Umkreis finden - dasselbe Kriterium wie CmdStore, nur als Helfer.
	private EntityAI FindNearbyContainer(float radius)
	{
		EntityAI best = null;
		float nearest = radius + 1.0;
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), radius, objects, cargos);
		foreach (Object obj : objects)
		{
			ItemBase cont = ItemBase.Cast(obj);
			if (!cont || cont == m_Npc)
				continue;
			if (cont.GetHierarchyParent() || !cont.GetInventory() || !cont.GetInventory().GetCargo())
				continue;
			float dist = vector.Distance(m_Npc.GetPosition(), cont.GetPosition());
			if (dist < nearest)
			{
				nearest = dist;
				best = cont;
			}
		}
		return best;
	}

	// Getragene Behaelter (Rucksack, Weste, Hose, Jacke ...) ausser den
	// beiden genannten Stücken - Ziel für Inhalt, der beim Kleidungstausch
	// umziehen muss.
	private void CollectOwnCargoHolders(EntityAI skipA, EntityAI skipB, array<EntityAI> holders)
	{
		int ac = m_Npc.GetInventory().AttachmentCount();
		for (int a = 0; a < ac; a++)
		{
			EntityAI att = m_Npc.GetInventory().GetAttachmentFromIndex(a);
			if (!att || att == skipA || att == skipB)
				continue;
			if (!att.GetInventory() || !att.GetInventory().GetCargo())
				continue;
			holders.Insert(att);
		}
	}

	// Inhalt eines getragenen Kleidungsstücks in ANDERE getragene Behälter
	// umziehen (nie ins Stück selbst zurück). Liefert die Anzahl bewegter
	// Items; was nicht passt, bleibt drin. Rückwärts iterieren, weil
	// Entfernen die Indizes schiebt.
	private int MoveGarmentCargoToSelf(EntityAI garment, EntityAI exclude)
	{
		if (!garment || !garment.GetInventory())
			return 0;
		CargoBase cargo = garment.GetInventory().GetCargo();
		if (!cargo)
			return 0;
		array<EntityAI> holders = new array<EntityAI>();
		CollectOwnCargoHolders(garment, exclude, holders);
		if (holders.Count() == 0)
			return 0;
		int moved = 0;
		for (int i = cargo.GetItemCount() - 1; i >= 0; i--)
		{
			EntityAI inner = cargo.GetItem(i);
			if (!inner || inner == exclude)
				continue;
			foreach (EntityAI holder : holders)
			{
				if (holder.GetInventory().TakeEntityToInventory(InventoryMode.SERVER, FindInventoryLocationType.CARGO, inner))
				{
					moved++;
					break;
				}
			}
		}
		return moved;
	}

	// Inhalt eines (getragenen) Kleidungsstücks sicher ausräumen, damit es
	// danach LEER abgelegt werden kann - ohne Inhaltsverlust (der alte
	// Kleidungswechsel-Bug). Reihenfolge seit 08.09.2026: erst die eigenen
	// anderen Behälter, dann ein naher Container, zuletzt einzeln auf den
	// Boden (dort wieder aufhebbar). Bodenreste landen in m_WearGroundList,
	// damit der Daemon sie nachsammelt (Viktors Sanitätskram lag sonst im
	// Wald). Liefert die Anzahl geretteter Items.
	private int EmptyGarmentCargo(EntityAI garment, EntityAI exclude)
	{
		if (!garment || !garment.GetInventory())
			return 0;
		CargoBase cargo = garment.GetInventory().GetCargo();
		if (!cargo)
			return 0;

		array<EntityAI> holders = new array<EntityAI>();
		CollectOwnCargoHolders(garment, exclude, holders);
		EntityAI container = FindNearbyContainer(30.0);
		int moved = 0;
		for (int i = cargo.GetItemCount() - 1; i >= 0; i--)
		{
			EntityAI inner = cargo.GetItem(i);
			if (!inner)
				continue;
			bool ok = false;
			foreach (EntityAI holder : holders)
			{
				if (holder.GetInventory().TakeEntityToInventory(InventoryMode.SERVER, FindInventoryLocationType.CARGO, inner))
				{
					ok = true;
					break;
				}
			}
			if (!ok && container && container.GetInventory())
				ok = container.GetInventory().TakeEntityToInventory(InventoryMode.SERVER, FindInventoryLocationType.CARGO, inner);
			if (!ok)
			{
				string innerType = inner.GetType();
				ItemBase looseItem = ItemBase.Cast(inner);
				if (looseItem)
					ok = m_Npc.eAI_DropItem(looseItem, true);
				if (ok)
				{
					if (m_WearGroundList != "")
						m_WearGroundList = m_WearGroundList + ", ";
					m_WearGroundList = m_WearGroundList + innerType;
				}
			}
			if (ok)
				moved++;
		}
		return moved;
	}

	// Hinweistext für das wear-Ergebnis: umgeräumter Inhalt und alles, was
	// am Boden liegt (der Daemon parst "AM BODEN:" und sammelt nach).
	private string WearLeftoverNote(EntityAI oldGarment, int preSaved)
	{
		string note = "";
		if (preSaved > 0)
			note = note + ", " + preSaved.ToString() + " Item(s) aus dem alten Stueck umgeraeumt";
		if (oldGarment && !oldGarment.GetHierarchyParent() && !CargoIsEmpty(oldGarment))
		{
			int left = oldGarment.GetInventory().GetCargo().GetItemCount();
			note = note + ", ACHTUNG: " + oldGarment.GetType() + " liegt mit " + left.ToString() + " Item(s) am Boden - loot_container(" + oldGarment.GetType() + ")";
		}
		if (m_WearGroundList != "")
			note = note + ", AM BODEN: " + m_WearGroundList;
		return note;
	}

	private void CmdWear(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		if (cmd.text == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "wear braucht text=Classname";
			return;
		}

		ItemBase wanted = null;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		foreach (EntityAI ent : items)
		{
			ItemBase item = ItemBase.Cast(ent);
			if (item && item.GetType() == cmd.text)
			{
				wanted = item;
				break;
			}
		}

		if (!wanted)
			wanted = FindNearestGroundItem(cmd.text, 10.0);

		if (!wanted)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "weder im Inventar noch am Boden (10 m): " + cmd.text;
			return;
		}

		// 08.09.2026: Inhalt des bisher getragenen Stuecks VOR dem Tausch in
		// die eigenen anderen Behälter umziehen. TakeToBodySlot kann sofort
		// gelingen (die eAI tauscht selbst) - dann lag das alte Stück MIT
		// Inhalt am Boden (Viktor: TShirt mit 4 Items im Wald). Was nicht
		// passt, behandelt der Blocker-Zweig unten.
		m_WearGroundList = "";
		ItemBase preBlocker = FindBlockingAttachment(wanted);
		int preSaved = 0;
		if (preBlocker && !CargoIsEmpty(preBlocker))
			preSaved = MoveGarmentCargoToSelf(preBlocker, wanted);

		if (TakeToBodySlot(wanted))
		{
			m_CmdStatus = "done";
			m_CmdDetail = cmd.text + " angezogen" + WearLeftoverNote(preBlocker, preSaved);
			return;
		}

		// Die eAI-Heuristik wollte nicht selbst tauschen (haelt das getragene
		// Stueck fuer gleichwertig): Tausch erzwingen - der Agent hat es so
		// entschieden. Blocker ausziehen, anziehen; wird der Slot erst im
		// naechsten Frame frei, uebernimmt der 1-Hz-Tick (UpdateWearRetry).
		ItemBase blocker = FindBlockingAttachment(wanted);
		if (blocker)
		{
			string blockerType = blocker.GetType();
			// Das alte Kleidungsstueck NIE einfach fallenlassen - ist es gefuellt,
			// faellt es MIT Inhalt zu Boden und der Inhalt geht verloren (der
			// bekannte Kleidungswechsel-Bug, der z.B. Igor 150 Birnen + Bandagen
			// kostete). Erst KOMPLETT mit Inhalt ins eigene Cargo stauen; geht das
			// nicht, nur ein LEERES Stueck fallenlassen, ein gefuelltes lieber den
			// Wechsel abbrechen lassen (Inhalt bleibt sicher am Koerper).
			string disposal;
			bool moved = false;
			if (m_Npc.GetInventory().TakeEntityToInventory(InventoryMode.SERVER, FindInventoryLocationType.CARGO, blocker))
				moved = true;
			// Verifizieren: sitzt der Blocker NOCH im selben Body-Slot, war der
			// Move nur scheinbar erfolgreich (bekanntes eAI-Muster - TakeEntity
			// liefert true, das attached Stueck bleibt aber im Slot). Dann NICHT
			// faelschlich "verstaut" melden, sonst laeuft TakeToBodySlot unten in
			// die aussichtslose Retry-Schleife "Slot wurde nicht frei".
			bool stillWorn = false;
			if (FindBlockingAttachment(wanted) == blocker)
				stillWorn = true;
			if (moved && !stillWorn)
			{
				disposal = blockerType + " verstaut";
			}
			else if (CargoIsEmpty(blocker))
			{
				if (!m_Npc.eAI_DropItem(blocker, true))
				{
					m_CmdStatus = "failed";
					m_CmdDetail = "konnte " + blockerType + " nicht ausziehen";
					return;
				}
				disposal = blockerType + " liegt am Boden";
			}
			else
			{
				// Alte Kleidung ist gefuellt und passt nicht ins eigene Inventar.
				// FRUEHER: harter Abbruch -> der Agent drehte Schleifen, weil er den
				// Inhalt der GETRAGENEN Kleidung nicht gezielt wegraeumen konnte
				// (store_container erfasst ihn nur teilweise, das Zelt war oft voll).
				// JETZT: Inhalt selbst ausraeumen (naher Container, sonst Boden -
				// nie im Stueck lassen), dann das geleerte Stueck ablegen und tauschen.
				int emptied = EmptyGarmentCargo(blocker, wanted);
				if (!CargoIsEmpty(blocker))
				{
					m_CmdStatus = "failed";
					m_CmdDetail = "konnte die alte " + blockerType + " nicht komplett leeren - manuell per store_container/drop ausraeumen, dann erneut";
					return;
				}
				if (!m_Npc.eAI_DropItem(blocker, true))
				{
					m_CmdStatus = "failed";
					m_CmdDetail = "alte " + blockerType + " geleert (" + emptied.ToString() + " Item(s) gesichert), aber Ausziehen scheiterte";
					return;
				}
				disposal = blockerType + " geleert (" + emptied.ToString() + " Item(s) gesichert) und abgelegt";
			}

			if (TakeToBodySlot(wanted))
			{
				m_CmdStatus = "done";
				m_CmdDetail = cmd.text + " angezogen, " + disposal + WearLeftoverNote(null, preSaved);
				return;
			}

			m_WearPendingItem = wanted;
			m_WearPendingTries = 0;
			m_CmdStatus = "running";
			m_CmdDetail = disposal + ", ziehe " + cmd.text + " an...";
			return;
		}

		// Kein tauschbares Stueck gefunden: Slots zur Diagnose mit ausgeben
		string slotInfo = "";
		TStringArray dbgSlots = new TStringArray();
		wanted.ConfigGetTextArray("inventorySlot", dbgSlots);
		foreach (string dbgSlot : dbgSlots)
			slotInfo = slotInfo + dbgSlot + " ";

		m_CmdStatus = "failed";
		m_CmdDetail = "kein freier Slot fuer " + cmd.text + " und nichts zum Tauschen gefunden (slots: " + slotInfo.Trim() + ")";
	}

	// Bestimmtes Inventar-Item in die Hand nehmen (die Auswahl-Intelligenz
	// liegt in der Taktik-Schicht des Daemons)
	private void CmdEquip(IsuCommand cmd)
	{
		// Wie CmdEquipBest: im Fahrzeug sofort klar scheitern statt 16 s Retry
		if (!NpcReadyOnFoot())
			return;

		if (cmd.text == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "equip braucht text=Classname";
			return;
		}

		ItemBase wanted = null;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		foreach (EntityAI ent : items)
		{
			ItemBase item = ItemBase.Cast(ent);
			if (item && item.GetType() == cmd.text)
			{
				wanted = item;
				break;
			}
		}

		if (!wanted)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "nicht im Inventar: " + cmd.text;
			return;
		}

		// Wie CmdEquipBest: gewaehlte Waffe entklemmen/pristine, dann den Async-
		// Retry-Pfad nutzen. Der synchrone Rueckgabewert von eAI_TakeItemToHands
		// ist KEIN Erfolgsbeleg (die Hand wird oft erst im naechsten Frame nach
		// EnsureHandsFree frei) - darum verifiziert UpdateEquipRetry per Tick und
		// meldet erst dann done/failed. Vorher scheiterte equip sofort hart
		// ("eAI_TakeItemToHands fehlgeschlagen"), waehrend equip_best klappte.
		wanted.SetHealth01("", "Health", 1.0);
		Weapon_Base wantedWpn = Weapon_Base.Cast(wanted);
		if (wantedWpn && wantedWpn.IsJammed())
			wantedWpn.SetJammed(false);
		if (!EnsureHandsFree(wanted))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = HandsBlockedDetail();
			return;
		}
		m_Npc.eAI_TakeItemToHands(wanted, true);
		// Lock ab jetzt: haelt das Messer, sobald es in der Hand liegt (Guard
		// prueft die Hand), und laeuft bis zum naechsten Befehl
		if (m_EquipMeleeLock && wanted.Expansion_IsMeleeWeapon())
			IsuAgentRegistry.SetMeleeLock(m_Npc, true);
		m_EquipPendingItem = wanted;
		m_EquipPendingType = cmd.text;
		m_EquipPendingTries = 0;
		m_CmdDetail = cmd.text;
		m_CmdStatus = "running";
	}

	private void CmdEngage(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		// Eigene Startzeit: StartWalk setzt m_CmdStartTime bei jedem Nachziehen
		// neu (Timeout lief gegen wandernde Gegner nie ab) und die Schuss-
		// Auswertung braucht den echten Kampfbeginn. Schon VOR der Zielsuche,
		// damit auch "kein Gegner" das C3-Format (|SCHUSS=|HAND=|ESK=) traegt.
		m_EngageStartTime = GetGame().GetTickTime();
		m_EngageShotsStart = IsuAgentRegistry.ShotCount(m_Npc);
		m_EngageEscalated = "";
		m_EngageMelee = false;

		// Naechster Infizierter wird Ziel: als Target registrieren (Awareness)
		// UND hinlaufen — erst auf kurze Distanz steigt der Threat-Level genug,
		// dass das eAI-Kampfsystem uebernimmt.
		EntityAI target = FindNearestHostile(100.0);
		if (!target)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = EngageResultDetail("kein Gegner (Infizierter/Raubtier) in 100 m");
			return;
		}

		m_Slinged = false;   // Kampf laeuft mit eAI-Default-Tempo, nicht Dauer-Sprint

		eAITargetInformation info = eAITargetInformation.GetTargetInformation(target);
		if (info)
			info.InsertAI(m_Npc);

		m_EngageTarget = target;
		if (cmd.text == "melee")
			m_EngageMelee = true;

		if (!StartWalk(target.GetPosition()))
		{
			m_EngageTarget = null;
			ReleaseMeleeLock();
			return;
		}

		// Nahkampf-Lock: Expansion darf das Messer nicht gegen die Schusswaffe
		// tauschen (modded eAIState_TakeItemToHands.Guard), bis Ende/Eskalation
		if (m_EngageMelee)
			IsuAgentRegistry.SetMeleeLock(m_Npc, true);

		m_CmdStatus = "running";
		m_CmdDetail = target.GetType();
	}

	// Nahkampf aufgeben und Expansion die Waffenwahl zurueckgeben (HP < 50 %
	// oder 3+ akute Gegner). Der Grund steht im engage-Ergebnis (ESK=...).
	private void EscalateEngage(string reason)
	{
		m_EngageEscalated = reason;
		ReleaseMeleeLock();
		Print("[IsuSurvivor] " + m_NpcName + ": Nahkampf-Lock geloest (" + reason + ")");
	}

	// Classnames der Waffen im Inventar, die seit 'since' gefeuert haben.
	// Expansion fuehrt pro Waffe serverseitig Weapon_Base.m_eAI_LastFiredTime
	// (Expansion Weapon_Base.c:23, gesetzt im EEFired-Serverzweig 329-341,
	// Zeitbasis GetTickTime, hoechstens 1x pro Sekunde aktualisiert).
	private string Isu_FiredSince(float since)
	{
		string fired = "";
		string firedList = ",";
		string firedType = "";
		array<EntityAI> firedItems = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, firedItems);
		foreach (EntityAI firedEnt : firedItems)
		{
			Weapon_Base firedWpn = Weapon_Base.Cast(firedEnt);
			if (!firedWpn)
				continue;
			if (firedWpn.m_eAI_LastFiredTime < since)
				continue;
			firedType = firedWpn.GetType();
			// exakter Listenvergleich (Izh18 ist Teilstring von Izh18Shotgun)
			if (firedList.IndexOf("," + firedType + ",") > -1)
				continue;
			firedList = firedList + firedType + ",";
			if (fired != "")
				fired = fired + ",";
			fired = fired + firedType;
		}
		return fired;
	}

	// engage-Ergebnis im Format der Schnittstelle C3:
	// "<Text>|SCHUSS=<Waffen seit engage-Start>|HAND=<Hand-Item>|ESK=<Grund>"
	// Python zerlegt an "|". SCHUSS faellt auf den Schusszaehler zurueck, wenn
	// m_eAI_LastFiredTime den Schuss wegen der 1-s-Drosselung nicht zeigt oder
	// die Waffe das Inventar verlassen hat.
	private string EngageResultDetail(string text)
	{
		string fired = "";
		string handType = "";
		if (m_Npc)
		{
			fired = Isu_FiredSince(m_EngageStartTime);
			if (fired == "" && IsuAgentRegistry.ShotCount(m_Npc) > m_EngageShotsStart)
			{
				fired = IsuAgentRegistry.LastShotWeapon(m_Npc);
				if (fired == "")
					fired = "unbekannte Waffe";
			}
			EntityAI handEnt = m_Npc.GetHumanInventory().GetEntityInHands();
			if (handEnt)
				handType = handEnt.GetType();
		}
		return text + "|SCHUSS=" + fired + "|HAND=" + handType + "|ESK=" + m_EngageEscalated;
	}

	private void CmdFlee(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		vector from = vector.Zero;
		bool hasFrom = false;

		EntityAI threat = FindNearestHostile(100.0);
		if (threat)
		{
			from = threat.GetPosition();
			hasFrom = true;
		}
		else if (cmd.x != 0 || cmd.z != 0)
		{
			from = ResolvePos(cmd);
			hasFrom = true;
		}

		vector myPos = m_Npc.GetPosition();
		vector away;
		if (!hasFrom)
		{
			// keine Bedrohung bekannt: in Blickrichtung 150 m
			away = myPos + m_Npc.GetDirection() * 150.0;
		}
		else
		{
			vector dir = myPos - from;
			dir[1] = 0;
			dir.Normalize();
			away = myPos + dir * 150.0;
		}

		away[1] = GetGame().SurfaceY(away[0], away[2]);

		if (!StartWalk(away))
			return;

		// Sprinten bis zur Ankunft, UpdateRunningCommand setzt zurueck
		m_Npc.SetMovementSpeedLimits(3.0, 3.0);
		m_CmdStatus = "running";
	}

	private void CmdAdoptNearest()
	{
		if (m_Npc && m_Npc.IsAlive())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "npc existiert bereits";
			return;
		}

		array<eAIBase> allAI = eAIBase.eAI_GetAll();
		eAIBase nearest = null;
		foreach (eAIBase ai : allAI)
		{
			if (!ai || !ai.IsAlive())
				continue;
			// Nur herrenlose Survivor uebernehmen - keine Trader-/Quest-NPCs
			// (z.B. ExpansionP2PTraderAI* vom Market-Modul)
			if (!ai.GetType().Contains("eAI_Survivor"))
				continue;
			// und keine Agenten anderer Slots!
			if (IsuAgentRegistry.IsAgent(ai))
				continue;
			nearest = ai;
			break;
		}

		if (!nearest)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "keine lebende eAI auf dem Server";
			return;
		}

		// Wie CmdSpawn: Remove fuer den alten Koerper sofort funken und den
		// koerpergebundenen Zustand nicht auf den neuen uebernehmen
		if (m_Npc && m_Npc != nearest)
			SendNametagRemove(m_Npc, m_NpcName);
		ResetBodyState();

		m_Npc = nearest;
		IsuAgentRegistry.Register(nearest, m_NpcName);
		m_CmdStatus = "done";
		m_CmdDetail = nearest.GetType();
	}

	// ------------------------------------------------------------ Sozialles

	private void CmdSay(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		if (cmd.text == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "say braucht text";
			return;
		}

		// Comic-Sprechblase: gesagten Text an alle Clients funken (das HUD zeigt
		// ihn als Blase ueber dem Kopf, wenn Comic-Chat im Menue aktiv ist).
		BroadcastSpeech(cmd.text);

#ifdef EXPANSIONMODCHAT
		// Expansion-Chat: erscheint bei Spielern in Rufweite (60 m) als normale
		// Direct-Chat-Zeile. ChatMP (vanilla) stellt seit Jahren nicht zu (T150586).
		ExpansionGlobalChatModule chatModule = ExpansionGlobalChatModule.s_Instance;
		if (!chatModule)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "ExpansionGlobalChatModule nicht initialisiert";
			return;
		}

		ExpansionChatMessageEventParams data = new ExpansionChatMessageEventParams(
			ExpansionChatChannels.CCDirect, m_NpcName, cmd.text, "");

		auto rpc = chatModule.Expansion_CreateRPC("RPC_AddChatMessage");
		rpc.Write(data);
		// GROSSER Radius = an ALLE Spieler auf der Karte zustellen, nicht nur
		// in 60 m. So siehst du die ganze NPC-Konversation im Chat, auch von
		// weit verstreuten NPCs (frueher waren weggelaufene NPCs unsichtbar).
		m_Npc.Expansion_SendNear(rpc, m_Npc.GetPosition(), 1000000.0, null, true);

		// Serverseitig in die Mission funneln (Logging/ADM wie Expansion selbst)
		g_Game.GetMission().OnEvent(ChatMessageEventTypeID, data);

		// Agenten in Hoerweite (60 m) bekommen die Aussage in ihren Chat-Ring -
		// so hoeren sich die NPCs gegenseitig (inkl. des Sprechers selbst)
		DeliverAgentChat(cmd.text);

		m_CmdStatus = "done";
		m_CmdDetail = "chat an alle Spieler (global)";
#else
		// Fallback ohne Expansion-Chat: engine-natives ChatMP (Zustellung in
		// DayZ 1.29 unbestaetigt, Bohemia-Ticket T150586)
		string line = m_NpcName + ": " + cmd.text;
		vector myPos = m_Npc.GetPosition();

		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);

		int sent = 0;
		foreach (Man man : players)
		{
			PlayerBase pb = PlayerBase.Cast(man);
			if (!pb || !pb.GetIdentity())
				continue;
			if (vector.Distance(myPos, pb.GetPosition()) > 60.0)
				continue;

			GetGame().ChatMP(man, line, "colorAction");
			sent++;
		}

		DeliverAgentChat(cmd.text);

		m_CmdStatus = "done";
		m_CmdDetail = "an " + sent.ToString() + " Spieler in Rufweite (ChatMP)";
#endif
	}

	// Comic-Sprechblase: NetworkID + gesagter Text an alle Clients (RPC_SAY).
	// Das IsuVoice-HUD speichert es zeitgestempelt und zeigt eine Blase fuer ~6s.
	private void BroadcastSpeech(string text)
	{
		int low, high;
		m_Npc.GetNetworkID(low, high);
		if (low == 0 && high == 0)
			return;
		Param3<int, int, string> data = new Param3<int, int, string>(low, high, text);
		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);
		foreach (Man man : players)
		{
			PlayerBase pb = PlayerBase.Cast(man);
			if (pb && pb.GetIdentity())
				GetGame().RPCSingleParam(pb, RPC_SAY, data, true, pb.GetIdentity());
		}
	}

	// Sprechblase-only: nur den Text als RPC funken, KEIN Chat. Der Daemon ruft
	// das auf, wenn Discord-Voice aktiv ist - dann spricht der NPC per Voice und
	// die Comic-Blase erscheint trotzdem (Comic-Chat an = hoeren UND sehen).
	private void CmdBubble(IsuCommand cmd)
	{
		if (!NpcReady())
			return;
		if (cmd.text == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "bubble braucht text";
			return;
		}
		BroadcastSpeech(cmd.text);
		m_CmdStatus = "done";
		m_CmdDetail = "bubble gefunkt";
	}

	private void CmdSayVoice(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		if (cmd.text == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "say_voice braucht text=SoundSet-Name";
			return;
		}

		// RPC an alle Spieler in Hoerweite: der IsuVoice-Client-Receiver spielt
		// das SoundSet 3D an der NPC-Position ab
		vector pos = m_Npc.GetPosition();
		Param2<string, vector> data = new Param2<string, vector>(cmd.text, pos);

		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);

		int sent = 0;
		foreach (Man man : players)
		{
			PlayerBase pb = PlayerBase.Cast(man);
			if (!pb || !pb.GetIdentity())
				continue;
			if (vector.Distance(pos, pb.GetPosition()) > 80.0)
				continue;

			GetGame().RPCSingleParam(pb, RPC_PLAY_VOICE, data, true, pb.GetIdentity());
			sent++;
		}

		m_CmdStatus = "done";
		m_CmdDetail = cmd.text + " an " + sent.ToString() + " Spieler";
	}

	static ExpansionMarkerModule s_MarkerModule;
	static ref map<string, vector> s_AgentMarkerPositions = new map<string, vector>();
	static ref map<string, string> s_AgentMarkerLabels = new map<string, string>();
	static float s_NextAgentMarkerTick;
	static int s_LastAgentMarkerCount;

	// Agentennamen + Marker pflegen (alle 3 s via CallLater aus
	// MissionServer.OnInit):
	//  1. NetworkID + Name an alle Clients funken - fuettert im IsuVoice-
	//     Client GetDisplayName(), damit die Expansion-Nametags beim
	//     Anvisieren "Viktor" statt des Skin-Namens zeigen.
	//  2. Expansion-Server-Marker (Karte + 3D-Welt, wie Trader-Marker) auf
	//     jeden lebenden Agenten setzen. Feste UID pro Name: Remove+Create
	//     wirkt als Positions-Update.
	// Slot-Index aus der Agenten-Id (feste Roster-Reihenfolge). 7 = unbekannt
	// (dynamisch entdeckter Slot) -> Client nutzt eine neutrale Farbe.
	static int SlotIndex(string id)
	{
		if (id == "viktor") return 0;
		if (id == "birgit") return 1;
		if (id == "igor") return 2;
		if (id == "konrad") return 3;
		return 7;
	}

	// Bridge-Instanz zu einem NPC finden (fuer Aktion/Slot im Nameplate-Feed).
	static IsuBridge FindByNpc(eAIBase ai)
	{
		foreach (string idB, IsuBridge instB : s_Instances)
		{
			if (instB.m_Npc == ai)
				return instB;
		}
		return null;
	}

	// Kurzes Aktions-Label fuers Namensschild. 0=kaempft 1=lootet 2=folgt
	// 3=geht 4=wartet. Der Client mappt die Id auf den Anzeigetext.
	int ActionLabelId()
	{
		// "kaempft" nur bei LAUFENDEM engage - m_CmdAction bleibt nach dem Ende
		// stehen, bis der naechste Befehl kommt (wait() schickt keinen), das
		// Label klebte sonst minutenlang auf "kaempft".
		if (m_CmdAction == "engage" && m_CmdStatus == "running")
			return 0;
		if (m_CmdStatus == "running" && (m_CmdAction == "loot_corpse" || m_CmdAction == "loot_container" || IsPickupAction() || m_CmdAction == "harvest"))
			return 1;
		if (m_Following || m_CmdAction == "follow")
			return 2;
		if (m_CmdStatus == "running" && (m_CmdAction == "move_to" || m_CmdAction == "flee" || m_CmdAction == "regroup"))
			return 3;
		return 4;
	}

	static void RemoveAgentMapMarker(string name)
	{
		string uid = "isu_agent_" + name;
		ExpansionMapSettings settings = GetExpansionSettings().GetMap();
		if (settings)
			settings.RemoveServerMarker(uid);
		s_AgentMarkerPositions.Remove(uid);
		s_AgentMarkerLabels.Remove(uid);
	}

	private string MapActivity()
	{
		if (m_CmdStatus == "running")
		{
			if (m_CmdAction.IndexOf("sgc_place_bs_") == 0 || m_CmdAction == "build_fence_frame" || m_CmdAction == "sgc_realign_bs_east")
				return "Building";
			if (m_CmdAction == "sgc_draw_bs_blueprint")
				return "Crafting";
			if (m_CmdAction == "eat" || m_CmdAction == "drink")
				return "Resupplying";
		}
		if (m_Npc && m_Npc.m_eAI_IsFightingFSM && m_Npc.TargetCount() > 0)
		{
			eAITarget target = m_Npc.GetTarget();
			if (target && !target.IsItem())
				return "Combat";
		}
		switch (ActionLabelId())
		{
			case 0: return "Combat";
			case 1: return "Looting";
			case 2: return "Following";
			case 3: return "Moving";
		}
		return "Waiting";
	}

	static void UpdateAgentMapMarker(ExpansionMapSettings settings, eAIBase ai, string name)
	{
		string uid = "isu_agent_" + name;
		IsuBridge bridge = FindByNpc(ai);
		string activity = "Waiting";
		if (bridge)
			activity = bridge.MapActivity();
		string label = name + " | " + activity;
		vector position = ai.GetPosition();
		vector previous;
		string oldLabel;
		if (s_AgentMarkerPositions.Find(uid, previous) && s_AgentMarkerLabels.Find(uid, oldLabel) && label == oldLabel && vector.DistanceSq(position, previous) < 9.0)
			return;

		settings.RemoveServerMarker(uid);
		ExpansionServerMarkerData marker = new ExpansionServerMarkerData(uid);
		marker.m_Persist = false;
		marker.Set3D(true);
		marker.SetName(label);
		marker.SetIconName("Persona");
		marker.SetColor(ARGB(255, 80, 220, 120));
		marker.SetPosition(position);
		marker.SetVisibility(EXPANSION_MARKER_VIS_WORLD | EXPANSION_MARKER_VIS_MAP);
		if (settings.AddServerMarker(marker))
		{
			s_AgentMarkerPositions.Set(uid, position);
			s_AgentMarkerLabels.Set(uid, label);
		}
	}

	static void BroadcastNametags()
	{
		if (IsuAgentRegistry.s_Npcs.Count() == 0)
			return;

		if (!s_MarkerModule)
			CF_Modules<ExpansionMarkerModule>.Get(s_MarkerModule);

		// Tote/verschwundene Koerper aus der Registry fegen (ihr Marker
		// geht mit; der Respawn registriert den Nachfolger und der
		// naechste Tick setzt den Marker neu)
		array<eAIBase> dead = new array<eAIBase>();
		foreach (eAIBase ai0, string name0 : IsuAgentRegistry.s_Npcs)
		{
			if (!ai0 || !ai0.IsAlive())
				dead.Insert(ai0);
		}
		if (dead.Count() > 0)
		{
			foreach (eAIBase d : dead)
			{
				string dname = IsuAgentRegistry.AgentName(d);
				if (s_MarkerModule)
					RemoveAgentMapMarker(dname);
				// Client: Namensschild der Leiche entfernen, sonst klebt es an
				// der Leiche, bis sie despawnt, statt auf den Respawn ueberzugehen.
				if (d)
				{
					SendNametagRemove(d, dname);
					// Nahkampf-Lock, Schusszaehler & Co. des toten Koerpers mit weg
					IsuAgentRegistry.ForgetBody(d);
				}
				IsuAgentRegistry.s_Npcs.Remove(d);
			}
		}

		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);

		float now = GetGame().GetTickTime();
		ExpansionMapSettings mapSettings = GetExpansionSettings().GetMap();
		bool updateMap = mapSettings && mapSettings.EnableServerMarkers && now >= s_NextAgentMarkerTick;
		if (updateMap)
		{
			s_NextAgentMarkerTick = now + 6.0;
			foreach (eAIBase mapAi, string mapName : IsuAgentRegistry.s_Npcs)
			{
				if (mapAi && mapAi.IsAlive())
					UpdateAgentMapMarker(mapSettings, mapAi, mapName);
			}
			if (s_AgentMarkerPositions.Count() != s_LastAgentMarkerCount)
			{
				s_LastAgentMarkerCount = s_AgentMarkerPositions.Count();
				Print("[IsuSurvivor] Active survivor map markers: " + s_LastAgentMarkerCount);
			}
		}

		foreach (eAIBase ai, string name : IsuAgentRegistry.s_Npcs)
		{
			if (!ai || !ai.IsAlive())
				continue;
			int low, high;
			ai.GetNetworkID(low, high);  // proto void - kein Rueckgabewert
			if (low == 0 && high == 0)
				continue;

			// HP (0..100), Slot (Identitaetsfarbe) und Aktion fuers Namensschild.
			// hp und slot in EINEN int gepackt (Param hat max 5 Felder):
			// packed = hp*8 + slot, slot 0..7. Client entpackt: hp=packed/8,
			// slot=packed%8.
			float hpF = ai.GetHealth("GlobalHealth", "Health");
			int hp = Math.Round(hpF);
			if (hp < 0)
				hp = 0;
			if (hp > 100)
				hp = 100;
			int slot = 7;
			int actionId = 4;
			IsuBridge inst = FindByNpc(ai);
			if (inst)
			{
				slot = SlotIndex(inst.m_Id);
				actionId = inst.ActionLabelId();
			}
			int packed = hp * 8 + slot;

			Param5<int, int, string, int, int> data = new Param5<int, int, string, int, int>(low, high, name, packed, actionId);

			// Gedanken-HUD: Absicht per RPC_INTENT - AUCH leer, damit der
			// Client eine geleerte Absicht (run_agent-Start, Respawn) loescht.
			// Frueher wurde nur Nicht-Leeres gefunkt und die alte Zeile blieb.
			Param3<int, int, string> intentData = null;
			if (inst)
				intentData = new Param3<int, int, string>(low, high, inst.m_Intent);

			// Squad-HUD: Position separat funken - der Client kennt Agenten
			// ausserhalb seiner Netzwerk-Bubble (~1 km) nicht als Objekt und
			// liess sie sonst aus dem Panel fallen (Birgit 24.10. nach dem
			// Respawn, 1,0-1,6 km entfernt). Ungarantiert: alle 3 s kommt ein
			// neuer Wert; ein alter Client ignoriert die unbekannte RPC-Id.
			Param3<int, int, vector> posData = new Param3<int, int, vector>(low, high, ai.GetPosition());

			foreach (Man man : players)
			{
				PlayerBase pb = PlayerBase.Cast(man);
				if (!pb || !pb.GetIdentity())
					continue;
				GetGame().RPCSingleParam(pb, RPC_NAMETAG, data, true, pb.GetIdentity());
				if (intentData)
					GetGame().RPCSingleParam(pb, RPC_INTENT, intentData, true, pb.GetIdentity());
				GetGame().RPCSingleParam(pb, RPC_AGENTPOS, posData, false, pb.GetIdentity());
			}
		}
	}

	// Namensschild eines (toten/abgeloesten) Koerpers bei allen Clients
	// entfernen: RPC_NAMETAG mit packed = -1. Aus BroadcastNametags (Tick-Weg)
	// UND direkt aus CmdSpawn/CmdAdoptNearest, bevor Register() den alten
	// Koerper still aus der Registry wirft (sonst verpasste der Client das
	// Remove, wenn der Respawn dem naechsten 3-s-Tick zuvorkam).
	static void SendNametagRemove(eAIBase body, string name)
	{
		if (!body)
			return;
		int dlow, dhigh;
		body.GetNetworkID(dlow, dhigh);
		if (dlow == 0 && dhigh == 0)
			return;
		Param5<int, int, string, int, int> rm = new Param5<int, int, string, int, int>(dlow, dhigh, name, -1, 4);
		array<Man> rplayers = new array<Man>();
		GetGame().GetPlayers(rplayers);
		foreach (Man rman : rplayers)
		{
			PlayerBase rpb = PlayerBase.Cast(rman);
			if (rpb && rpb.GetIdentity())
				GetGame().RPCSingleParam(rpb, RPC_NAMETAG, rm, true, rpb.GetIdentity());
		}
		Print("[IsuSurvivor] Nametag-Remove " + name + " (" + dlow.ToString() + "/" + dhigh.ToString() + ")");
	}

	// Supervisor-Status (arena_status.txt, geschrieben von
	// arena_supervisor.py) bei Aenderung an alle Clients funken -
	// das In-Game-Menue zeigt ihn in der Statuszeile.
	static string s_LastArenaStatus = "";

	static void TickArenaStatus()
	{
		FileHandle fh = OpenFile("$profile:IsuSurvivor/arena_status.txt", FileMode.READ);
		if (fh == 0)
			return;
		string line;
		FGets(fh, line);
		CloseFile(fh);

		if (line == "" || line == s_LastArenaStatus)
			return;
		s_LastArenaStatus = line;

		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);
		Param1<string> data = new Param1<string>(line);
		foreach (Man man : players)
		{
			PlayerBase pb = PlayerBase.Cast(man);
			if (!pb || !pb.GetIdentity())
				continue;
			GetGame().RPCSingleParam(pb, ISUSRV_RPC_ARENA_STATUS, data, true, pb.GetIdentity());
		}
	}

	// Verwaiste Agenten-Marker entfernen (z.B. nach Server-Crash aus den
	// persistierten MapSettings) - einmalig beim Missionsstart.
	static void CleanupAgentMarkers()
	{
		if (!s_MarkerModule)
			CF_Modules<ExpansionMarkerModule>.Get(s_MarkerModule);
		if (!s_MarkerModule)
			return;

		ExpansionMapSettings mapSettings = GetExpansionSettings().GetMap();
		if (!mapSettings)
			return;

		TStringArray stale = new TStringArray();
		foreach (ExpansionMarkerData marker : mapSettings.ServerMarkers)
		{
			if (marker && marker.GetUID().IndexOf("isu_agent_") == 0)
				stale.Insert(marker.GetUID());
		}
		foreach (string uid : stale)
			s_MarkerModule.RemoveServerMarker(uid);

		if (stale.Count() > 0)
			Print("[IsuSurvivor] " + stale.Count().ToString() + " verwaiste Agenten-Marker entfernt");
	}

	// Eigene Aussage an ALLE Agenten zustellen - Funkgeraete-Fiktion, wie
	// beim Spieler-Chat (OnChatAll). Mit dem alten 60-m-Limit verstummte
	// die Gruppe, sobald sie sich zum Looten verteilte.
	private IsuBridge SgcAvailableClanPeer(string slot, float reach)
	{
		IsuBridge peer;
		if (!SgcWorldSlot() || m_SgcTeam.IndexOf("sgc-squad-") != 0 || !s_Instances.Find(slot, peer) || !peer || peer == this || !peer.SgcWorldSlot() || peer.m_SgcTeam != m_SgcTeam || !peer.m_Npc || !peer.m_Npc.IsAlive())
			return null;
		if (m_Npc.IsUnconscious() || m_Npc.m_eAI_IsFightingFSM || peer.m_Npc.IsUnconscious() || peer.m_Npc.IsInTransport() || peer.m_Npc.m_eAI_IsFightingFSM || peer.m_CmdStatus == "running" || vector.Distance(m_Npc.GetPosition(), peer.m_Npc.GetPosition()) > reach)
			return null;
		return peer;
	}

	private bool SgcHandoffApproachPosition(string slot, out vector target)
	{
		m_CmdStatus = "failed";
		m_CmdDetail = "Clan delivery requires a nearby available clan member on foot";
		IsuBridge peer = SgcAvailableClanPeer(slot, 18.0);
		if (!peer || m_Npc.IsBleeding() || peer.m_Npc.IsBleeding())
			return false;
		vector from = m_Npc.GetPosition();
		vector peerPosition = peer.m_Npc.GetPosition();
		float horizontal = Dist2D(from, peerPosition);
		if (horizontal <= 1.0 || Math.AbsFloat(from[1] - peerPosition[1]) > 0.65)
			return false;
		vector direction = from - peerPosition;
		direction[1] = 0;
		vector request = peerPosition + direction * (1.0 / horizontal);
		m_CmdDetail = "No dry, clear ground near the planned waypoint for the clan delivery";
		if (!SgcSpawnClearance.GroundAt(request, target))
			return false;
		if (Math.AbsFloat(target[1] - peerPosition[1]) > 0.45 || !SgcSpawnClearance.BodyClear(target, m_Npc))
			return false;
		m_CmdDetail = "";
		return true;
	}

	private void StopSgcHandoffApproach()
	{
		if (!m_Npc.m_eAI_IsFightingFSM && !m_Npc.IsInTransport() && !m_Npc.IsUnconscious())
			CmdStop();
		m_SgcHandoffTargetSlot = "";
		m_CmdStatus = "failed";
		m_CmdDetail = "Clan delivery approach interrupted or its meeting point is no longer reachable";
	}

	private void SgcTransferClanMaterial(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		m_CmdDetail = "Clan material handoff requires two nearby available clan members";
		IsuBridge peer = SgcAvailableClanPeer(cmd.target, 2.0);
		if (!peer)
			return;
		string material = cmd.text;
		if (material != "Paper" && material != "Nail" && material != "WoodenPlank" && material != "WoodenLog" && material != "MetalPlate" && material != "MetalWire")
		{
			m_CmdDetail = "Item is not an approved clan construction material";
			return;
		}
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		m_CmdDetail = "No usable owned material or recipient cargo space";
		foreach (EntityAI entity : inventory)
		{
			ItemBase item = ItemBase.Cast(entity);
			if (!item || item.GetType() != material || item.IsRuined() || item.GetHierarchyRoot() != m_Npc || item.Expansion_IsInventoryLocked())
				continue;
			float quantity = 1;
			if (item.HasQuantity())
				quantity = item.GetQuantity();
			if (quantity <= 0)
				continue;
			InventoryLocation location;
			if (!peer.m_Npc.eAI_FindFreeInventoryLocationFor(item, FindInventoryLocationType.CARGO, location))
				continue;
			m_Npc.eAI_TakeItemToLocation(item, location);
			if (!item || item.GetHierarchyRoot() != peer.m_Npc || (item.HasQuantity() && item.GetQuantity() != quantity))
			{
				m_CmdDetail = "Clan handoff outcome unconfirmed";
				return;
			}
			m_CmdStatus = "done";
			m_CmdDetail = "Delivered " + material + " x" + quantity.ToString() + " to " + peer.m_Id;
			return;
		}
	}

	private void SgcSocialGreet(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		IsuBridge peer;
		if (!SgcWorldSlot() || !s_Instances.Find(cmd.target, peer) || peer == this || !peer.m_Npc || !peer.m_Npc.IsAlive() || m_Npc.m_eAI_IsFightingFSM || peer.m_Npc.m_eAI_IsFightingFSM || vector.Distance(m_Npc.GetPosition(), peer.m_Npc.GetPosition()) > 8.0)
		{
			m_CmdDetail = "A nearby survivor available for conversation is required";
			return;
		}
		string greeting = "Hello, " + peer.m_NpcName + ". Have you found anything useful nearby?";
		string reply = "Hello, " + m_NpcName + ". I'm still looking.";
		if (m_SgcTeam == peer.m_SgcTeam)
			reply = "I'll tell the group if I find supplies.";
		peer.OnChat(4, m_NpcName, greeting);
		OnChat(4, peer.m_NpcName, reply);
		BroadcastSpeech(greeting);
		peer.BroadcastSpeech(reply);
		m_CmdStatus = "done";
		m_CmdDetail = "Spoke with " + peer.m_NpcName;
	}

	private void DeliverAgentChat(string text)
	{
		if (!m_Npc)
			return;

		foreach (string otherId, IsuBridge other : s_Instances)
		{
			if (!other.m_Npc || !other.m_Npc.IsAlive())
				continue;
			other.OnChat(4, m_NpcName, text);
		}
	}

	private void CmdFollow(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		PlayerBase target = null;
		float nearest = 181.0;   // bis ~180 m: eine wandernde Loot-Kolonne verliert follow sonst staendig (100 m zu eng)

		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);

		foreach (Man man : players)
		{
			PlayerBase pb = PlayerBase.Cast(man);
			if (!pb || !pb.GetIdentity())
				continue;
			if (cmd.text != "" && pb.GetIdentity().GetName() != cmd.text)
				continue;

			float d = vector.Distance(m_Npc.GetPosition(), pb.GetPosition());
			if (d < nearest)
			{
				nearest = d;
				target = pb;
			}
		}

		if (!target)
		{
			// Kein (menschlicher) Spieler gefunden: einem NPC-KAMERADEN per Name
			// folgen. eAI-NPCs haben keine Identity und fielen oben raus - darum
			// scheiterte "follow <NPC-Name>" bisher ausnahmslos und der Squad
			// konnte ohne Menschen nicht zusammenbleiben. Wir treten der Gruppe
			// des Kameraden bei (eAI-Formation laesst uns ihm in Formation folgen).
			if (cmd.text != "")
			{
				eAIBase mate = null;
				float nearestMate = 181.0;
				foreach (eAIBase ai, string nm : IsuAgentRegistry.s_Npcs)
				{
					if (!ai || ai == m_Npc || !ai.IsAlive())
						continue;
					if (nm != cmd.text)
						continue;
					float dm = vector.Distance(m_Npc.GetPosition(), ai.GetPosition());
					if (dm < nearestMate)
					{
						nearestMate = dm;
						mate = ai;
					}
				}

				if (mate)
				{
					eAIGroup mgroup = mate.GetGroup();
					if (!mgroup)
						mgroup = eAIGroup.GetGroupByLeader(mate, true, CreateFactionByName("civilian"));
					if (mgroup)
					{
						m_Npc.DisableSimulation(false);
						m_Npc.SetGroup(mgroup);
						m_Npc.SetMovementSpeedLimits(2.0, 3.0);
						m_Following = true;
						m_CmdStatus = "done";
						m_CmdDetail = "folge Kamerad " + cmd.text;
						return;
					}
				}
			}

			// Kein exakter Namensmatch und kein Kamerad. Weicht der Funk-/Voice-
			// Name vom DayZ-Profilnamen ab (z.B. "Isualc" im Voice vs. "Clausi"
			// im Spiel), scheiterte follow hier. Ist genau EIN menschlicher
			// Spieler (mit Identity; eAI haben keine) in Reichweite, ist er
			// eindeutig gemeint - ihm folgen statt zu scheitern.
			PlayerBase soleHuman = null;
			int humanCount = 0;
			foreach (Man man2 : players)
			{
				PlayerBase pb2 = PlayerBase.Cast(man2);
				if (!pb2 || !pb2.GetIdentity())
					continue;
				if (vector.Distance(m_Npc.GetPosition(), pb2.GetPosition()) > 180.0)
					continue;
				humanCount = humanCount + 1;
				soleHuman = pb2;
			}

			if (humanCount == 1 && soleHuman)
			{
				target = soleHuman;
			}
			else
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "weder Spieler noch Kamerad '" + cmd.text + "' in 180 m";
				return;
			}
		}

		// Gruppenbeitritt: der NPC wird Mitglied der Spielergruppe und folgt
		// dem Leader in Formation (eAI FollowFormation-FSM). Faction explizit
		// auf civilian: hat der Spieler noch KEINE Gruppe, faellt
		// GetGroupByLeader sonst auf den eAIFactionRaiders-Default
		// (eAIGroup.c) zurueck und die Spielergruppe waere feindlich.
		eAIGroup group = eAIGroup.GetGroupByLeader(target, true, CreateFactionByName("civilian"));
		if (!group)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "keine Gruppe fuer Spieler erzeugbar";
			return;
		}

		m_Npc.DisableSimulation(false);
		m_Npc.SetGroup(group);
		// Alte HALT-Wegpunkte abraeumen (von einem frueheren stop), sonst
		// folgt der NPC zwar laut Status, bewegt sich aber keinen Meter.
		group.ClearWaypoints();
		m_Npc.SetMovementSpeedLimits(2.0, 3.0);
		m_Following = true;

		m_CmdStatus = "done";
		m_CmdDetail = "folge " + target.GetIdentity().GetName();
	}

	private void CmdUnfollow()
	{
		if (!NpcReady())
			return;

		EnsureOwnGroup();

		eAIGroup group = m_Npc.GetGroup();
		if (group)
		{
			group.ClearWaypoints();
			group.AddWaypoint(m_Npc.GetPosition());
		}

		m_CmdStatus = "done";
	}

	// Fahrzeug-Regel Teil 2: gewollter Ausstieg. Gibt den Ausstieg im
	// 4_World-Patch frei und verlaesst die Fahrergruppe, damit die
	// Sitz-Bleib-Bedingung faellt und das FSM den Ausstieg faehrt.
	private void CmdVehicleExit()
	{
		if (!NpcReady())
			return;

		if (!m_Npc.IsInTransport())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "nicht in einem Fahrzeug";
			return;
		}

		IsuAgentRegistry.SetVehicleExit(m_Npc, true);
		EnsureOwnGroup();

		m_CmdStatus = "done";
		m_CmdDetail = "Ausstieg eingeleitet";
	}

	// Item direkt ins Inventar erzeugen (Inventar-Wiederherstellung nach
	// Respawn; die Steuerung liegt im Runner)
	private void CmdGiveItem(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		if (cmd.text == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "give_item braucht text=Classname";
			return;
		}

		EntityAI created = m_Npc.GetInventory().CreateInInventory(cmd.text);
		if (!created)
		{
			// Boden-Fallback (Schnittstelle C7): passt das Item nicht mehr ins
			// Inventar, neben dem NPC ablegen statt es zu verlieren (Birgit
			// 24.10.: 13 Items "verloren", darunter Crowbar und SteakKnife).
			// run_agent zaehlt "am Boden: " separat und nennt es im Weckruf.
			Object groundObj = GetGame().CreateObjectEx(cmd.text, m_Npc.GetPosition(), ECE_PLACE_ON_SURFACE);
			ItemBase groundItem = ItemBase.Cast(groundObj);
			if (groundItem)
			{
				// wie drop: 4 h statt der kurzen Boden-Lifetime
				groundItem.SetLifetime(14400);
				m_CmdStatus = "done";
				m_CmdDetail = "am Boden: " + cmd.text;
				return;
			}
			if (groundObj)
				GetGame().ObjectDelete(groundObj);
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Platz oder unbekannt: " + cmd.text;
			return;
		}

		m_CmdStatus = "done";
		m_CmdDetail = cmd.text;
	}

	// Restore-Pfad fuer Kleidung: Stueck vor den Fuessen erzeugen und sofort
	// per CmdWear anziehen (Slot-Tausch samt Inhaltssicherung). give_item
	// legte Kleidung per CreateInInventory ins Cargo - beim Spawn-Restore
	// füllte sie damit den Platz, den sie schaffen sollte (Viktor 08.09.:
	// 16 von 40 Items "kein Platz", darunter Bandagen). Passt das Stück an
	// keinen Körperslot, wandert es wie bei give_item ins Cargo.
	private void CmdGiveWear(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		if (cmd.text == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "give_wear braucht text=Classname";
			return;
		}

		Object obj = GetGame().CreateObjectEx(cmd.text, m_Npc.GetPosition(), ECE_PLACE_ON_SURFACE);
		ItemBase created = ItemBase.Cast(obj);
		if (!created)
		{
			if (obj)
				GetGame().ObjectDelete(obj);
			m_CmdStatus = "failed";
			m_CmdDetail = "unbekannt oder kein Item: " + cmd.text;
			return;
		}

		CmdWear(cmd);
		if (m_CmdStatus != "failed")
			return;

		string wearDetail = m_CmdDetail;
		if (m_Npc.GetInventory().TakeEntityToInventory(InventoryMode.SERVER, FindInventoryLocationType.CARGO, created))
		{
			m_CmdStatus = "done";
			m_CmdDetail = cmd.text + " ins Cargo gelegt (nicht anziehbar: " + wearDetail + ")";
			return;
		}
		GetGame().ObjectDelete(created);
		m_CmdStatus = "failed";
		m_CmdDetail = "kein Platz: " + cmd.text + " (" + wearDetail + ")";
	}

	// Item direkt an einen anderen Survivor uebergeben (Inventar-zu-Inventar,
	// ohne Boden-Zwischenstation - viel zuverlaessiger als drop+pickup).
	// cmd.text = "Zielname|Classname".
	private void CmdHandOver(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		// Am LETZTEN "|" trennen: Classnames enthalten nie "|", Agentennamen
		// koennten es (Menue erlaubt freie Namen) - so bleibt der Name intakt.
		int sep = cmd.text.LastIndexOf("|");
		if (sep < 0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "hand_over braucht text=Zielname|Classname";
			return;
		}
		string targetName = cmd.text.Substring(0, sep);
		string wantedType = cmd.text.Substring(sep + 1, cmd.text.Length() - sep - 1);

		eAIBase receiver = IsuAgentRegistry.FindByName(targetName);
		if (!receiver)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein lebender Survivor namens '" + targetName + "'";
			return;
		}
		if (vector.Distance(m_Npc.GetPosition(), receiver.GetPosition()) > 12.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = targetName + " ist zu weit weg (max 12 m fuer Uebergabe)";
			return;
		}

		// Nur LOSE Items aus Cargo (Rucksack/Weste/Hose ...) uebergeben. Der alte
		// Filter !GetHierarchyParent() schloss JEDES Inventar-Item aus (alles im
		// Inventar hat einen Parent) - 14 give_to am 24.10., 0 Erfolge, Viktor
		// lernte daraus eine falsche Regel. Hand-Items bewusst NICHT: die
		// Uebergabe liefe ueber Hand-Anim/WeaponManager des EMPFAENGERS
		// (eAI_TakeItemToLocation, eAIBase.c:10604-10630). Getragenes und in
		// Waffen Gestecktes ebenfalls nicht.
		ItemBase wanted = null;
		bool seenNotLoose = false;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			ItemBase it = ItemBase.Cast(ent);
			if (!it || it.GetType() != wantedType)
				continue;
			if (Weapon_Base.Cast(it.GetHierarchyParent()))
			{
				seenNotLoose = true;
				continue;
			}
			InventoryLocation hoLoc = new InventoryLocation();
			if (!it.GetInventory().GetCurrentInventoryLocation(hoLoc))
				continue;
			if (hoLoc.GetType() != InventoryLocationType.CARGO)
			{
				seenNotLoose = true;
				continue;
			}
			wanted = it;
			break;
		}
		if (!wanted)
		{
			m_CmdStatus = "failed";
			if (seenNotLoose)
				m_CmdDetail = wantedType + " ist in der Hand, am Koerper oder steckt in einer Waffe - erst aus der Hand nehmen bzw. ausziehen/abbauen, dann give_to";
			else
				m_CmdDetail = "nicht im Rucksack/Cargo: " + wantedType;
			return;
		}

		// Kleidung NICHT ueber eAI_TakeItemToInventory: dessen IsClothing-Zweig
		// wuerde beim Empfaenger das getragene Stueck abwerfen und tauschen
		// (eAIBase.c:10496-10541). Stattdessen direkt in dessen Cargo.
		bool given = false;
		if (wanted.IsClothing())
			given = receiver.GetInventory().TakeEntityToInventory(InventoryMode.SERVER, FindInventoryLocationType.CARGO, wanted);
		else
			given = receiver.eAI_TakeItemToInventory(wanted, false);

		if (given)
		{
			m_CmdStatus = "done";
			m_CmdDetail = wantedType + " an " + targetName + " uebergeben";
		}
		else
		{
			m_CmdStatus = "failed";
			m_CmdDetail = targetName + " hat keinen Platz fuer " + wantedType;
		}
	}

	// Waffe schultern (in den Ruecken/Schulter-Slot) und auf Sprinttempo
	// gehen - fuer lange Wege ohne Gefahr. Bei Gefahr zieht der Daemon per
	// "unsling" (= equip_best) automatisch wieder die Waffe.
	private void CmdSling()
	{
		if (!NpcReadyOnFoot())
			return;

		ItemBase inHands = ItemBase.Cast(m_Npc.GetHumanInventory().GetEntityInHands());
		if (inHands && !Weapon_Base.Cast(inHands))
		{
			// nichts (Waffen-)maessiges in der Hand - nur Tempo hochsetzen
			inHands = null;
		}

		bool stowed = false;
		if (inHands)
		{
			if (!m_Npc.eAI_TakeItemToInventory(inHands, false))
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "kein Platz zum Schultern (Ruecken/Schulter belegt?)";
				return;
			}
			stowed = true;
		}

		m_Slinged = true;                        // haelt das Sprinttempo ueber Folge-Wege
		m_Npc.SetMovementSpeedLimits(3.0, 3.0);  // Sprint freigeben
		m_CmdStatus = "done";
		if (stowed)
			m_CmdDetail = "Waffe geschultert, schnelles Tempo";
		else
			m_CmdDetail = "Haende frei, schnelles Tempo";
	}

	// Gegenstueck zu sling: Waffe wieder ziehen UND das Sprinttempo
	// zuruecknehmen (sonst rennt der NPC dauerhaft, hoher Verbrauch).
	private void CmdUnsling()
	{
		m_Slinged = false;
		CmdEquipBest();
		if (m_Npc)
			m_Npc.SetMovementSpeedLimits(2.0, 3.0);
	}

	// Zur aktuellen Position des gefolgten Spielers laufen (gegen
	// Koordinaten-Tippfehler). Nimmt den menschlichen Gruppenleader, sonst
	// den im Namen genannten / naechsten Spieler.
	// Seit 24.10.2026 auch zu KAMERADEN per Name (regroup Igor): frueher nahm
	// es stur den menschlichen Gruppenleader bzw. suchte nur echte Spieler
	// ("kein Spieler zum Sammeln gefunden", Konrad landete beim Spieler statt
	// bei Viktor). Der Name kommt als String mit - NIE GetIdentity() auf eine
	// eAI aufrufen, die hat keine Identity (NULL-Pointer im Server-Tick).
	// Das Ziel wird in UpdateWalk alle 5 s nachgefuehrt (300-s-Deckel).
	private void CmdRegroup(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		PlayerBase target = null;
		string targetName = "";
		string missNote = "";

		// 1) Kamerad mit genau diesem Namen (lebend, nicht man selbst)
		if (cmd.text != "")
		{
			eAIBase mate = IsuAgentRegistry.FindByName(cmd.text);
			if (mate && mate != m_Npc && mate.IsAlive())
			{
				target = mate;
				targetName = cmd.text;
			}
		}

		// 2) Menschlicher Gruppenleader - ohne Namen oder wenn er gemeint ist
		PlayerBase leader = null;
		eAIGroup group = m_Npc.GetGroup();
		if (group)
		{
			PlayerBase groupLeader = PlayerBase.Cast(group.GetLeader());
			if (groupLeader && groupLeader.GetIdentity() && groupLeader != m_Npc)
				leader = groupLeader;
		}
		if (!target && leader)
		{
			if (cmd.text == "" || leader.GetIdentity().GetName() == cmd.text)
			{
				target = leader;
				targetName = leader.GetIdentity().GetName();
			}
		}

		// 3) Echter Spieler (mit Identity) per Name bzw. der naechste
		if (!target)
		{
			float nearest = 100000.0;
			array<Man> players = new array<Man>();
			GetGame().GetPlayers(players);
			foreach (Man man : players)
			{
				PlayerBase pb = PlayerBase.Cast(man);
				if (!pb || !pb.GetIdentity() || pb == m_Npc)
					continue;
				if (cmd.text != "" && pb.GetIdentity().GetName() != cmd.text)
					continue;
				float d = vector.Distance(m_Npc.GetPosition(), pb.GetPosition());
				if (d < nearest)
				{
					nearest = d;
					target = pb;
					targetName = pb.GetIdentity().GetName();
				}
			}
		}

		// 4) Name passt auf niemanden (tot, vertippt, Funk-Alias): wie frueher
		// zum menschlichen Leader - aber ehrlich mit Hinweis im Ergebnis
		if (!target && leader)
		{
			target = leader;
			targetName = leader.GetIdentity().GetName();
			missNote = " ('" + cmd.text + "' nicht gefunden)";
		}

		if (!target)
		{
			m_CmdStatus = "failed";
			if (cmd.text != "")
				m_CmdDetail = "weder Kamerad noch Spieler '" + cmd.text + "' zum Sammeln gefunden";
			else
				m_CmdDetail = "kein Spieler zum Sammeln gefunden";
			return;
		}

		if (Dist2D(m_Npc.GetPosition(), target.GetPosition()) <= 4.0)
		{
			m_CmdStatus = "done";
			m_CmdDetail = "schon bei " + targetName + missNote;
			return;
		}

		// Ziel VOR StartWalk merken (StartWalk -> EnsureOwnGroup verlaesst die
		// Spielergruppe, danach waere der Leader nicht mehr auffindbar)
		m_RegroupTarget = target;
		m_RegroupTargetName = targetName;
		m_RegroupStart = GetGame().GetTickTime();
		m_LastRegroupRetarget = m_RegroupStart;

		if (!StartWalk(target.GetPosition()))
		{
			m_RegroupTarget = null;
			return;
		}
		m_CmdStatus = "running";
		m_CmdDetail = "auf dem Weg zu " + targetName + missNote;
	}

	// Naechste Tuer oeffnen oder schliessen. text = "open" (Default) | "close".
	// Hinweis: Beim Pathfinding oeffnet die eAI Tueren selbst; dieser Befehl
	// ist fuer gezieltes Oeffnen/Schliessen (z.B. "mach die Tuer zu").
	private void CmdDoor(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		bool wantOpen = (cmd.text != "close");

		Building bestBuilding = null;
		int bestIndex = -1;
		float bestDist = 5.1;

		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), 15.0, objects, cargos);

		foreach (Object obj : objects)
		{
			Building building = Building.Cast(obj);
			if (!building || building.GetDoorCount() == 0)
				continue;

			int doorIndex = building.GetNearestDoorBySoundPos(m_Npc.GetPosition());
			if (doorIndex < 0)
				continue;

			vector doorPos = building.GetDoorSoundPos(doorIndex);
			float dist = vector.Distance(m_Npc.GetPosition(), doorPos);
			if (dist < bestDist)
			{
				bestDist = dist;
				bestBuilding = building;
				bestIndex = doorIndex;
			}
		}

		if (!bestBuilding)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "keine Tuer in 5 m - erst zum Gebaeude laufen";
			return;
		}

		if (bestBuilding.IsDoorLocked(bestIndex))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Tuer ist versperrt";
			return;
		}

		bool isOpen = bestBuilding.IsDoorOpen(bestIndex);

		if (wantOpen)
		{
			if (isOpen)
			{
				m_CmdStatus = "done";
				m_CmdDetail = "Tuer war schon offen";
				return;
			}
			bestBuilding.OpenDoor(bestIndex);
			m_CmdStatus = "done";
			m_CmdDetail = "Tuer geoeffnet";
		}
		else
		{
			if (!isOpen)
			{
				m_CmdStatus = "done";
				m_CmdDetail = "Tuer war schon zu";
				return;
			}
			bestBuilding.CloseDoor(bestIndex);
			m_CmdStatus = "done";
			m_CmdDetail = "Tuer geschlossen";
		}
	}

	// ------------------------------------------------- Survival: Wasser/Feuer

	private Object FindNearestWell(float radius)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), radius, objects, cargos);

		foreach (Object obj : objects)
		{
			if (obj.GetType().Contains("Well_Pump"))
				return obj;
		}
		return null;
	}

	private FireplaceBase FindNearestFireplace(float radius, bool mustBurn)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), radius, objects, cargos);

		foreach (Object obj : objects)
		{
			FireplaceBase fireplace = FireplaceBase.Cast(obj);
			if (!fireplace)
				continue;
			if (mustBurn && !fireplace.IsBurning())
				continue;
			return fireplace;
		}
		return null;
	}

	// Anzahl Items in einem Objekt (Cargo + Attachments, ohne das Objekt selbst)
	private int CountContents(EntityAI ent)
	{
		if (!ent || !ent.GetInventory())
			return 0;

		int count = 0;
		array<EntityAI> items = new array<EntityAI>();
		ent.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI child : items)
		{
			if (child != ent)
				count++;
		}
		return count;
	}

	private int CountItemType(string classname)
	{
		int count = 0;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			if (ent.GetType() == classname)
				count++;
		}
		return count;
	}

	private void CmdDrinkWell()
	{
		if (!NpcReadyOnFoot())
			return;
		if (!CanSelfConsume())
			return;

		if (!FindNearestWell(4.0))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Brunnen in 4 m - erst zum Brunnen laufen (kind=water in der Umgebung)";
			return;
		}

		float wellRoom = 1200.0;
		if (m_Npc.GetStomach())
			wellRoom -= m_Npc.GetStomach().GetStomachVolume();
		if (wellRoom < 50.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Magen voll - erst verdauen";
			return;
		}
		PlayerConsumeData data = new PlayerConsumeData();
		data.m_Type = EConsumeType.ENVIRO_WELL;
		data.m_Amount = Math.Min(150.0, wellRoom);
		data.m_LiquidType = LIQUID_WATER;
		data.m_Agents = 0;

		if (m_Npc.Consume(data))
		{
			m_CmdStatus = "done";
			m_CmdDetail = "am Brunnen getrunken (+" + data.m_Amount.ToString() + ")";
		}
		else
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Trinken fehlgeschlagen";
		}
	}

	private void CmdFillContainer()
	{
		if (!NpcReadyOnFoot())
			return;

		if (!FindNearestWell(4.0))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Brunnen in 4 m";
			return;
		}

		Bottle_Base bottle = null;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			bottle = Bottle_Base.Cast(ent);
			if (bottle)
				break;
		}

		if (!bottle)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Fluessigkeitsbehaelter im Inventar";
			return;
		}

		bottle.SetLiquidType(LIQUID_WATER);
		bottle.SetQuantity(bottle.GetQuantityMax());

		m_CmdStatus = "done";
		m_CmdDetail = bottle.GetType() + " mit Wasser gefuellt";
	}

	private bool CanSelfConsume()
	{
		if (m_Npc.IsUnconscious() || !m_Npc.CanEatAndDrink())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kann gerade nicht selbst essen/trinken (bewusstlos oder Mund bedeckt)";
			return false;
		}
		return true;
	}

	// Eine orale Medikamentendosis; niemals eine ganze Packung als Nahrung.
	private void CmdTakeMedicine(IsuCommand cmd)
	{
		if (!NpcReady())
			return;
		if (!CanSelfConsume())
			return;
		if (cmd.text != "VitaminBottle" && cmd.text != "TetracyclineAntibiotics" && cmd.text != "CharcoalTablets" && cmd.text != "PainkillerTablets" && cmd.text != "ChelatingTablets")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein unterstuetztes orales Medikament";
			return;
		}
		array<EntityAI> medItems = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, medItems);
		foreach (EntityAI medEntity : medItems)
		{
			Edible_Base medItem = Edible_Base.Cast(medEntity);
			if (!medItem || medItem.GetType() != cmd.text || medItem.IsRuined() || medItem.GetQuantity() < 1)
				continue;
			if (m_Npc.Consume(medItem, 1.0, EConsumeType.ITEM_SINGLE_TIME))
			{
				m_CmdStatus = "done";
				m_CmdDetail = "eine Dosis " + cmd.text + " eingenommen; Wirkung abwarten";
				return;
			}
		}
		m_CmdStatus = "failed";
		m_CmdDetail = "Medikament fehlt oder konnte nicht eingenommen werden";
	}

	// Material verbrauchen (Crafting-Grundbaustein; Rezeptlogik im Daemon).
	// text = Classname, y = Anzahl Entities (Default 1)
	private void CmdConsumeItem(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		int wanted = Math.Round(cmd.y);
		if (wanted < 1)
			wanted = 1;

		int removed = 0;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			if (removed >= wanted)
				break;
			if (ent.GetType() != cmd.text)
				continue;

			ItemBase item = ItemBase.Cast(ent);
			// Piles (stackedUnit "pcs"): quantity = Stueckzahl, teilweise abziehen
			if (item && item.ConfigGetString("stackedUnit") == "pcs" && item.GetQuantity() > 1)
			{
				int avail = Math.Round(item.GetQuantity());
				int take = wanted - removed;
				if (take >= avail)
				{
					GetGame().ObjectDelete(ent);
					removed += avail;
				}
				else
				{
					item.AddQuantity(-take);
					removed += take;
				}
			}
			else
			{
				GetGame().ObjectDelete(ent);
				removed++;
			}
		}

		if (removed < wanted)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "nur " + removed.ToString() + "/" + wanted.ToString() + "x " + cmd.text;
			return;
		}

		m_CmdStatus = "done";
		m_CmdDetail = removed.ToString() + "x " + cmd.text + " verbraucht";
	}

	private void CmdLightFire()
	{
		if (!NpcReadyOnFoot())
			return;

		FireplaceBase fireplace = FindNearestFireplace(3.0, false);
		if (!fireplace)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Lagerfeuer in 3 m (erst craft fireplace)";
			return;
		}

		if (fireplace.IsBurning())
		{
			m_CmdStatus = "done";
			m_CmdDetail = "brennt schon";
			return;
		}

		if (CountItemType("Matchbox") == 0 && CountItemType("PetrolLighter") == 0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Zuendmittel (Matchbox/PetrolLighter) im Inventar";
			return;
		}

		// Brennmaterial direkt ins Feuer legen (die Taktik-Schicht hat dem NPC
		// dafuer vorher Sticks per consume_item abgezogen)
		fireplace.GetInventory().CreateInInventory("WoodenStick");
		fireplace.GetInventory().CreateInInventory("WoodenStick");
		fireplace.GetInventory().CreateInInventory("WoodenStick");
		fireplace.GetInventory().CreateInInventory("Rag");

		fireplace.StartFire(true);

		if (fireplace.IsBurning())
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Feuer brennt";
		}
		else
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "zuendet nicht (Regen? Brennmaterial?)";
		}
	}

	private void CmdCook()
	{
		if (!NpcReadyOnFoot())
			return;

		if (!FindNearestFireplace(4.0, true))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein brennendes Feuer in 4 m";
			return;
		}

		int cooked = 0;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			Edible_Base edible = Edible_Base.Cast(ent);
			if (!edible || !edible.GetFoodStage())
				continue;
			if (edible.GetFoodStage().GetFoodStageType() == FoodStageType.RAW)
			{
				edible.GetFoodStage().ChangeFoodStage(FoodStageType.BAKED);
				cooked++;
			}
		}

		if (cooked == 0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "nichts Rohes im Inventar";
			return;
		}

		m_CmdStatus = "done";
		m_CmdDetail = cooked.ToString() + " Item(s) gegart";
	}

	// EXPERIMENTELL: Zaun-Rahmen bauen (Basis fuer Basebuilding-Ausbau)
#ifdef BS_BaseBuilding
	private ItemBase m_SgcBlueprintPaper;
	private bool m_SgcBlueprintActionStarted;

	private bool SgcHasBsBlueprint()
	{
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		foreach (EntityAI item : inventory)
		{
			if (BSBB_Blueprint.Cast(item))
				return true;
		}
		return false;
	}

	private void SgcRealignBsEast(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		m_CmdStatus = "failed";
		string owner = m_Npc.SgcTerritoryOwnerID();
		if (m_Id != "viktor" || owner == "" || m_Npc.m_eAI_IsFightingFSM || !FileExist("$profile:IsuSurvivor/sgc-bs-realign-east.txt"))
		{
			m_CmdDetail = "East frame maintenance requires enabled authorization and Viktor out of combat";
			return;
		}
		SgcBsPlacementIdentity.s_Pilot = m_Npc;
		SgcBsPlacementIdentity.s_Owner = owner;
		if (cmd.text == "cleanup_south" || cmd.text == "cleanup_north")
			SgcCleanBsMirror(cmd.text == "cleanup_north");
		else
			SgcRealignBsEastOwned();
		SgcBsPlacementIdentity.s_Pilot = null;
		SgcBsPlacementIdentity.s_Owner = "";
	}

	private void SgcCleanBsMirror(bool north)
	{
		vector site = "3870.5 31.903749 6793";
		if (north)
			site = "3870.5 31.876251 6797";
		BSBB_Territory territory = BSBB_Territory.Get();
		if (!territory || !territory.IsMember(m_Npc, site) || vector.Distance(m_Npc.GetPosition(), site) > 5.0)
		{
			m_CmdDetail = "Viktor must be within reach of his own misplaced repair frame";
			return;
		}
		BSBB_Base frame = SgcFindBsFrame(site);
		if (!frame)
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Misplaced repair frame is clear";
			return;
		}
		array<BSBB_Base> closures = new array<BSBB_Base>();
		frame.BSBB_MountedClosures(closures);
		if (vector.Distance(frame.GetPosition(), site) > 0.08 || closures.Count() > 0)
		{
			m_CmdDetail = "The found piece differs from the misplaced repair frame";
			return;
		}

		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI entity : items)
		{
			ItemBase hammer = ItemBase.Cast(entity);
			if (!hammer || hammer.IsRuined() || hammer.GetType() != "Hammer")
				continue;
			string reason = BSBB_Jobs.ReasonDismantle(m_Npc, frame, hammer);
			if (reason != "" || !SgcHoldBsItem(hammer) || !BSBB_Jobs.Dismantle(m_Npc, frame, hammer))
			{
				m_CmdDetail = "BS denied removing the misplaced repair frame: " + reason;
				return;
			}
			m_CmdStatus = "done";
			m_CmdDetail = "BS removed the misplaced repair frame at " + site;
			return;
		}
		m_CmdDetail = "Viktor needs his hammer to remove the misplaced repair frame";
	}

	private void SgcRealignBsEastOwned()
	{
		vector eastSite = "3878.5 32.052498 6793";
		vector anchorSite = "3874.5 31.903749 6793";
		BSBB_Territory territory = BSBB_Territory.Get();
		if (!territory || !territory.IsMember(m_Npc, eastSite) || !territory.IsMember(m_Npc, anchorSite) || vector.Distance(m_Npc.GetPosition(), eastSite) > 5.0)
		{
			m_CmdDetail = "Viktor must be within reach of both owned foundation sites";
			return;
		}

		BSBB_Base anchor = SgcFindBsFrame(anchorSite);
		BSBB_Base east = SgcFindBsFrame(eastSite);
		if (!anchor)
		{
			m_CmdDetail = "The original western reference frame is missing";
			return;
		}
		vector anchorPosition = anchor.GetPosition();
		if (east)
		{
			vector eastPosition = east.GetPosition();
			if (Math.AbsFloat(eastPosition[1] - anchorPosition[1]) <= 0.01)
			{
				m_CmdStatus = "done";
				m_CmdDetail = "The eastern foundation is already aligned";
				return;
			}
			if (vector.Distance(eastPosition, eastSite) > 0.08)
			{
				m_CmdDetail = "The east frame differs from the approved object";
				return;
			}
			array<BSBB_Base> closures = new array<BSBB_Base>();
			east.BSBB_MountedClosures(closures);
			if (closures.Count() > 0)
			{
				m_CmdDetail = "The eastern foundation supports mounted pieces";
				return;
			}
		}

		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		float planks = 0;
		float nails = 0;
		ItemBase hammer;
		ItemBase blueprint;
		foreach (EntityAI entity : items)
		{
			ItemBase item = ItemBase.Cast(entity);
			if (!item || item.IsRuined())
				continue;
			if (item.GetType() == "WoodenPlank")
				planks += item.GetQuantity();
			else if (item.GetType() == "Nail")
				nails += item.GetQuantity();
			else if (item.GetType() == "Hammer")
				hammer = item;
			else if (BSBB_Blueprint.Cast(item))
				blueprint = item;
		}
		if (planks < 3 || nails < 6 || !blueprint || (east && !hammer))
		{
			m_CmdDetail = "Reserve three planks and six nails for the replacement frame, plus Viktor's hammer and blueprint";
			return;
		}

		if (east)
		{
			string reason = BSBB_Jobs.ReasonDismantle(m_Npc, east, hammer);
			if (reason != "" || !SgcHoldBsItem(hammer) || !BSBB_Jobs.Dismantle(m_Npc, east, hammer))
			{
				m_CmdDetail = "BS denied dismantling the approved east frame: " + reason;
				return;
			}
			if (SgcFindBsFrame(eastSite))
			{
				m_CmdDetail = "BS has not finished removing the east frame; recheck before rebuilding";
				return;
			}
		}

		IsuCommand rebuild = new IsuCommand();
		rebuild.x = eastSite[0];
		rebuild.y = anchorPosition[1];
		rebuild.z = eastSite[2];
		rebuild.text = "snap";
		SgcPlaceBsPieceOwned(rebuild, false);
	}

	private BSBB_Base SgcFindBsFrame(vector site)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 1.0, objects, cargos);
		foreach (Object nearby : objects)
		{
			if (nearby && nearby.GetType() == "BSBB_FOUND4_FR" && Dist2D(site, nearby.GetPosition()) <= 0.35)
				return BSBB_Base.Cast(nearby);
		}
		return null;
	}

	private void SgcRaidBsEntry(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		string owner = m_Npc.SgcTerritoryOwnerID();
		vector site = Vector(cmd.x, cmd.y, cmd.z);
		if (!SgcWorldSlot() || owner == "" || m_Npc.Expansion_IsInSafeZone() || m_Npc.m_eAI_IsFightingFSM || vector.Distance(m_Npc.GetPosition(), site) > 2.0)
		{
			m_CmdDetail = "Raid requires an eligible survivor within reach and outside safe zones";
			return;
		}
		BSBB_Territory territory = BSBB_Territory.Get();
		if (!territory)
			return;
		SgcBsPlacementIdentity.s_Pilot = m_Npc;
		SgcBsPlacementIdentity.s_Owner = owner;
		bool ownSite = territory.IsMember(m_Npc, site);
		SgcBsPlacementIdentity.s_Pilot = null;
		SgcBsPlacementIdentity.s_Owner = "";
		if (ownSite)
		{
			m_CmdDetail = "Raid refused on the survivor's own territory";
			return;
		}
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 1.0, objects, cargos);
		foreach (Object object : objects)
		{
			BSBB_Base piece = BSBB_Base.Cast(object);
			if (!piece || piece.GetType() != cmd.text || vector.Distance(piece.GetPosition(), site) > 0.35 || !piece.BSBB_Finished())
				continue;
			string type = piece.GetType();
			if (type.IndexOf("BSBB_DOOR") != 0 && type.IndexOf("BSBB_GATE") != 0)
				continue;
			array<EntityAI> items = new array<EntityAI>();
			m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
			foreach (EntityAI entity : items)
			{
				BSBB_C4Base charge = BSBB_C4Base.Cast(entity);
				if (!charge || charge.IsRuined() || BSBB_C4Base.BSBB_Goal(piece, charge.BSBB_ChargeType()) != piece)
					continue;
				if (!SgcHoldBsItem(charge) || !BSBB_RaidSchedule.Allows(piece, piece.BSBB_Finished()))
					break;
				charge.BSBB_Plant(m_Npc, piece, site);
				if (!charge || charge.IsPendingDeletion() || charge.ToDelete())
				{
					m_CmdStatus = "done";
					m_CmdDetail = "Native BS raid charge planted";
					return;
				}
				break;
			}
		}
		m_CmdDetail = "No eligible entrance or native BS charge placement denied";
	}

	private void SgcFinishBsFloor(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		vector site = ResolvePos(cmd);
		string owner = m_Npc.SgcTerritoryOwnerID();
		if (!SgcWorldSlot() || owner.IndexOf("sgc:sgc-squad-") != 0 || m_Npc.m_eAI_IsFightingFSM || !FileExist("$profile:IsuSurvivor/sgc-bs-foundation.txt") || Dist2D(site, m_Npc.GetPosition()) > 4.0)
		{
			m_CmdDetail = "Floor finishing requires a nearby clan builder out of combat";
			return;
		}
		SgcBsPlacementIdentity.s_Pilot = m_Npc;
		SgcBsPlacementIdentity.s_Owner = owner;
		SgcFinishBsFloorOwned(site, cmd.target == "clan_supply");
		SgcBsPlacementIdentity.s_Pilot = null;
		SgcBsPlacementIdentity.s_Owner = "";
	}

	private void SgcFinishBsFloorOwned(vector site, bool clanSupply)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 3.0, objects, cargos);
		BSBB_Territory territory = BSBB_Territory.Get();
		foreach (Object object : objects)
		{
			BSBB_Base piece = BSBB_Base.Cast(object);
			if (!piece || Dist2D(piece.GetPosition(), site) > 0.35 || !SgcCanUseBsPiece(piece, territory, true))
				continue;
			if (piece.GetType() == "BSBB_FOUND4_T1")
			{
				SgcNoteBsBuildPose(piece);
				m_CmdStatus = "done";
				m_CmdDetail = "Owned floor is finished";
				return;
			}
			if (piece.GetType() != "BSBB_FOUND4_FR")
				continue;
			array<EntityAI> items = new array<EntityAI>();
			m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
			foreach (EntityAI entity : items)
			{
				ItemBase hammer = ItemBase.Cast(entity);
				if (!hammer || hammer.GetType() != "Hammer" || hammer.IsRuined())
					continue;
				if (!SgcHoldBsItem(hammer))
					break;
				array<ref BSBB_CostItem> bill = BSBB_Materials.CostOf("BSBB_FOUND4_T1");
				array<ItemBase> materialSources = new array<ItemBase>();
				array<ItemBase> groundSources = new array<ItemBase>();
				array<ref IsuBuildMaterialUse> materialUse = new array<ref IsuBuildMaterialUse>();
				if (clanSupply)
				{
					SgcBsSupplyScope.Actor = m_Npc;
					SgcBsSupplyScope.Owner = m_Npc.SgcTerritoryOwnerID();
					SgcBsSupplyScope.Site = site;
				}
				bool observed = SgcObserveBsCost(bill, materialSources, groundSources, materialUse);
				bool funded = observed && SgcBsSupplyCovers(bill, materialSources, site, clanSupply);
				bool upgraded = funded && BSBB_Jobs.Upgrade(m_Npc, piece, hammer, "BSBB_FOUND4_T1");
				SgcBsSupplyScope.Actor = null;
				SgcBsSupplyScope.Owner = "";
				if (!observed)
				{
					m_CmdDetail = "Native floor upgrade requires a configured material bill";
					return;
				}
				if (!funded)
				{
					m_CmdDetail = "Native floor bill needs authorized clan supplies in range";
					return;
				}
				if (upgraded)
				{
					array<Object> replacements = new array<Object>();
					GetGame().GetObjectsAtPosition3D(site, 3.0, replacements, cargos);
					foreach (Object replacement : replacements)
					{
						BSBB_Base floor = BSBB_Base.Cast(replacement);
						if (floor && floor.GetType() == "BSBB_FOUND4_T1" && Dist2D(floor.GetPosition(), site) <= 0.35 && SgcCanUseBsPiece(floor, territory, true))
						{
							if (!SgcVerifyBsCost(bill, materialSources, groundSources, materialUse))
								return;
							SgcNoteBsBuildPose(floor);
							m_CmdStatus = "done";
							m_CmdDetail = "Native BS floor upgrade completed";
							return;
						}
					}
					m_CmdDetail = "Native BS upgrade outcome unconfirmed";
					return;
				}
				break;
			}
			m_CmdDetail = "Native BS floor upgrade denied or no intact hammer";
			return;
		}
		m_CmdDetail = "No owned foundation at the planned floor site";
	}

	private bool SgcCanStageBsSupply(vector site, BSBB_Territory territory, bool floor, string mode)
	{
		if (floor)
		{
			array<Object> objects = new array<Object>();
			array<CargoBase> cargos = new array<CargoBase>();
			GetGame().GetObjectsAtPosition3D(site, 3.0, objects, cargos);
			foreach (Object object : objects)
			{
				BSBB_Base frame = BSBB_Base.Cast(object);
				if (frame && frame.GetType() == "BSBB_FOUND4_FR" && frame.BSBB_Owner() == m_Npc.SgcTerritoryOwnerID() && Dist2D(frame.GetPosition(), site) <= 0.35 && SgcCanUseBsPiece(frame, territory, true))
					return true;
			}
			m_CmdDetail = "No matching clan-owned frame for the supply drop";
			return false;
		}
		if (!territory.CanBuild(m_Npc, site) || (mode != "outdoor" && mode != "snap"))
		{
			m_CmdDetail = "Foundation supply staging requires a permitted native site";
			return false;
		}
		BSBB_PlaceRequest request = new BSBB_PlaceRequest();
		request.m_Holo = "BSBB_FOUND4_HOLO";
		request.m_Mode = BSBB_PlaceRequest.MODE_FREE;
		request.m_Pos = site;
		request.m_Yaw = 0;
		return SgcConfigureBsFoundation(request, mode, 0, territory, true);
	}

	private bool SgcCanStageBsWallSupply(vector site, BSBB_Territory territory, string hostClass)
	{
		if (!territory)
			return false;
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 3.0, objects, cargos);
		string owner = m_Npc.SgcTerritoryOwnerID();
		foreach (Object object : objects)
		{
			BSBB_Base host = BSBB_Base.Cast(object);
			if (host && host.GetType() == hostClass && host.BSBB_Owner() == owner && Dist2D(host.GetPosition(), site) <= 0.35 && SgcCanUseBsPiece(host, territory, false))
				return true;
		}
		m_CmdDetail = "No matching clan-owned finished host for construction supplies";
		return false;
	}

	private void SgcStageBsWallSupply(IsuCommand cmd)
	{
		if (cmd.target != "BSBB_WALL4_FR" && cmd.target != "BSBB_WALL4_PLK" && cmd.target != "BSBB_WALLWIN_FR" && cmd.target != "BSBB_WALLWIN_PLK" && cmd.target != "BSBB_WALLDOOR_FR" && cmd.target != "BSBB_WALLDOOR_PLK" && cmd.target != "BSBB_DOOR1_T1" && cmd.target != "BSBB_FLATROOF4_FR" && cmd.target != "BSBB_FLATROOF4_T1")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Wall supply staging requires a supported native wall bill";
			return;
		}
		SgcStageBsSupply(cmd, false, cmd.target, true);
	}

	private void SgcStageBsSupply(IsuCommand cmd, bool floor, string pieceType, bool wall)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		vector site = ResolvePos(cmd);
		vector position = m_Npc.GetPosition();
		string owner = m_Npc.SgcTerritoryOwnerID();
		BSBB_Territory territory = BSBB_Territory.Get();
		if (!FileExist("$profile:IsuSurvivor/sgc-bs-foundation.txt") || m_Npc.m_eAI_IsFightingFSM || Dist2D(position, site) > 3.0 || !SgcBsOutsideAllowed(territory, site))
		{
			m_CmdDetail = "BS supplies require an eligible clan builder near the site";
			return;
		}
		SgcBsPlacementIdentity.s_Pilot = m_Npc;
		SgcBsPlacementIdentity.s_Owner = owner;
		bool approved = false;
		if (wall)
		{
			string hostClass = "BSBB_FOUND4_T1";
			if (pieceType == "BSBB_DOOR1_T1")
				hostClass = "BSBB_WALLDOOR_PLK";
			else if (pieceType == "BSBB_FLATROOF4_FR" || pieceType == "BSBB_FLATROOF4_T1")
				hostClass = "BSBB_WALL4_PLK";
			approved = SgcCanStageBsWallSupply(site, territory, hostClass);
		}
		else
			approved = SgcCanStageBsSupply(site, territory, floor, cmd.target);
		SgcBsPlacementIdentity.s_Pilot = null;
		SgcBsPlacementIdentity.s_Owner = "";
		if (!approved)
			return;
		array<ref BSBB_CostItem> bill = BSBB_Materials.CostOf(pieceType);
		bool requiredMaterial = false;
		if (bill)
		{
			foreach (BSBB_CostItem cost : bill)
			{
				if (cost.cls == cmd.text)
					requiredMaterial = true;
			}
		}
		if (!requiredMaterial)
		{
			m_CmdDetail = "Item is outside the native construction bill";
			return;
		}
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		foreach (EntityAI entity : inventory)
		{
			ItemBase carried = ItemBase.Cast(entity);
			if (!carried || carried.GetType() != cmd.text || carried.IsRuined() || carried.IsPendingDeletion())
				continue;
			int quantity = BSBB_Materials.Units(carried);
			m_Npc.m_eAI_LastDroppedItem = null;
			if (quantity <= 0 || !m_Npc.eAI_DropItemImpl(carried))
				break;
			ItemBase dropped = m_Npc.m_eAI_LastDroppedItem;
			bool stillHeld = carried && !carried.IsPendingDeletion() && carried.GetHierarchyRootPlayer() == m_Npc;
			if (stillHeld || !dropped || dropped.GetHierarchyParent() || dropped.GetType() != cmd.text || BSBB_Materials.Units(dropped) != quantity || vector.Distance(dropped.GetPosition(), position) > 2.0)
			{
				m_CmdDetail = "Supply drop outcome unconfirmed";
				return;
			}
			dropped.m_SgcBsSupplyOwner = owner;
			dropped.m_SgcBsSupplySite = site;
			dropped.SetLifetime(14400);
			m_CmdStatus = "done";
			m_CmdDetail = "Staged native " + cmd.text + " for the clan construction site";
			return;
		}
		m_CmdDetail = "No usable held stack was dropped at the clan site";
	}

	private bool SgcBsSupplyCovers(array<ref BSBB_CostItem> bill, array<ItemBase> sources, vector site, bool strict)
	{
		string owner = m_Npc.SgcTerritoryOwnerID();
		// Check the same source order the native consumer uses before committing.
		foreach (BSBB_CostItem cost : bill)
		{
			int remaining = cost.amount;
			foreach (ItemBase source : sources)
			{
				if (remaining <= 0)
					break;
				if (!source || source.IsPendingDeletion() || !source.IsKindOf(cost.cls))
					continue;
				bool carried = source.GetHierarchyRootPlayer() == m_Npc;
				if (!carried && (strict || source.m_SgcBsSupplyOwner != "") && !source.SgcBsSupplyFor(owner, site))
					return false;
				remaining -= BSBB_Materials.Units(source);
			}
			if (remaining > 0)
				return false;
		}
		return true;
	}

	private bool SgcBsOutsideAllowed(BSBB_Territory territory, vector site)
	{
		BSBB_ConfigData settings = BSBB_Config.Get();
		if (!SgcWorldSlot() || m_Npc.SgcTerritoryOwnerID().IndexOf("sgc:sgc-squad-") != 0 || !BSBB_TerritoryBS.Cast(territory))
			return false;
		if (!settings || !settings.FreeBuild || !settings.FreeBuild.Enabled || !settings.Placement || !settings.Placement.WorldCollision || !territory.BuildsOutside(m_Npc) || m_Npc.Expansion_IsInSafeZone())
			return false;
		ExpansionTerritoryModule expansion;
		CF_Modules<ExpansionTerritoryModule>.Get(expansion);
		if (!expansion)
			return false;
		return !expansion.IsInTerritoryOrPerimeter(site, GetExpansionSettings().GetTerritory().TerritorySize, GetExpansionSettings().GetTerritory().TerritoryPerimeterSize);
	}

	private bool SgcObserveBsCost(array<ref BSBB_CostItem> bill, array<ItemBase> sources, array<ItemBase> ground, array<ref IsuBuildMaterialUse> observed)
	{
		BSBB_ConfigData settings = BSBB_Config.Get();
		if (!settings || !settings.Pieces || !bill || bill.Count() == 0)
			return false;
		BSBB_Materials.Sources(m_Npc, settings.Pieces.MaterialsRadius, sources);
		foreach (ItemBase item : sources)
		{
			if (item && !item.GetHierarchyParent())
				ground.Insert(item);
		}
		foreach (BSBB_CostItem cost : bill)
		{
			IsuBuildMaterialUse before = new IsuBuildMaterialUse();
			before.classname = cost.cls;
			before.quantity = BSBB_Materials.Count(sources, cost.cls);
			before.ground_quantity = BSBB_Materials.Count(ground, cost.cls);
			observed.Insert(before);
		}
		return true;
	}

	private bool SgcVerifyBsCost(array<ref BSBB_CostItem> bill, array<ItemBase> sources, array<ItemBase> ground, array<ref IsuBuildMaterialUse> observed)
	{
		for (int i = 0; i < bill.Count(); i++)
		{
			BSBB_CostItem cost = bill[i];
			IsuBuildMaterialUse used = observed[i];
			used.quantity -= BSBB_Materials.Count(sources, cost.cls);
			used.ground_quantity -= BSBB_Materials.Count(ground, cost.cls);
			if (used.quantity != cost.amount || used.ground_quantity < 0 || used.ground_quantity > used.quantity)
			{
				m_CmdDetail = "Native BS outcome unconfirmed: material delta for " + cost.cls;
				return false;
			}
		}
		m_SgcBuildReceiptId = m_CmdId;
		m_SgcBuildMaterialsUsed = observed;
		return true;
	}

	private bool SgcCanUseBsPiece(BSBB_Base piece, BSBB_Territory territory, bool upgrade)
	{
		if (!piece || piece.IsPendingDeletion() || piece.IsDamageDestroyed() || !territory)
			return false;
		vector pos = piece.GetPosition();
		if (upgrade && !territory.CanUpgrade(m_Npc, pos))
			return false;
		if (!upgrade && !territory.CanBuild(m_Npc, pos))
			return false;
		string owner = piece.BSBB_Owner();
		if (owner != "" && owner != m_Npc.SgcTerritoryOwnerID())
			return false;
		if (territory.IsMember(m_Npc, pos))
			return true;
		return owner != "" && SgcBsOutsideAllowed(territory, pos);
	}

	private void SgcNoteBsBuildPose(BSBB_Base piece)
	{
		vector pos = piece.GetPosition();
		vector angles = piece.GetOrientation();
		float terrainMin;
		float terrainMax;
		BSBB_Placement.TerrainLow(BSBB_Catalog.Info(piece), pos, angles[0], terrainMin, terrainMax);
		m_SgcBuildPose = new IsuBuildPose();
		m_SgcBuildPose.classname = piece.GetType();
		m_SgcBuildPose.x = pos[0];
		m_SgcBuildPose.y = pos[1];
		m_SgcBuildPose.z = pos[2];
		m_SgcBuildPose.terrain_min_y = terrainMin;
		m_SgcBuildPose.terrain_max_y = terrainMax;
	}

	private void SgcNoteBsWallBuildPose(BSBB_Base piece, BSBB_Base host, string receiver, string male, BSBB_Base roofSupport = null, string roofMale = "")
	{
		SgcNoteBsBuildPose(piece);
		if (!m_SgcBuildPose || !host)
			return;
		vector hostPosition = host.GetPosition();
		m_SgcBuildPose.host_classname = host.GetType();
		m_SgcBuildPose.host_x = hostPosition[0];
		m_SgcBuildPose.host_y = hostPosition[1];
		m_SgcBuildPose.host_z = hostPosition[2];
		m_SgcBuildPose.host_receiver = receiver;
		m_SgcBuildPose.host_male = male;
		if (roofSupport)
		{
			vector pos = roofSupport.GetPosition();
			m_SgcBuildPose.roof_support = new IsuBsRoofSupport();
			m_SgcBuildPose.roof_support.classname = roofSupport.GetType();
			m_SgcBuildPose.roof_support.x = pos[0];
			m_SgcBuildPose.roof_support.y = pos[1];
			m_SgcBuildPose.roof_support.z = pos[2];
			m_SgcBuildPose.roof_support.receiver = "Top";
			m_SgcBuildPose.roof_support.male = roofMale;
		}
	}

	private BSBB_Base SgcBsFloorSurface(vector near, out vector contact)
	{
		Object touched;
		vector normal;
		float fraction;
		PhxInteractionLayers layers = PhxInteractionLayers.ROADWAY | PhxInteractionLayers.BUILDING;
		if (DayZPhysics.RayCastBullet(near + "0 1.2 0", near - "0 0.75 0", layers, m_Npc, touched, contact, normal, fraction) && normal[1] >= 0.8)
		{
			BSBB_Base hitFloor = BSBB_Base.Cast(touched);
			if (SgcOwnedBsDeck(hitFloor))
				return hitFloor;
		}

		// Roadway proxies may expose a foot surface without returning the piece as the ray hit.
		float road = GetGame().SurfaceRoadY3D(near[0], near[1] + 0.85, near[2], RoadSurfaceDetection.UNDER);
		float ground = GetGame().SurfaceY(near[0], near[2]);
		if (road <= ground + 0.04 || Math.AbsFloat(road - near[1]) > 0.8)
			return null;
		contact = Vector(near[0], road, near[2]);
		array<Object> nearby = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(contact, 3.3, nearby, cargos);
		BSBB_Base matchedFloor;
		foreach (Object item : nearby)
		{
			BSBB_Base floor = BSBB_Base.Cast(item);
			if (!SgcOwnedBsDeck(floor))
				continue;
			vector modelPoint = floor.WorldToModel(contact);
			vector bounds[2];
			if (!floor.GetCollisionBox(bounds) || Math.AbsFloat(modelPoint[1]) > 0.45)
				continue;
			vector minimum = bounds[0];
			vector maximum = bounds[1];
			if (modelPoint[0] < minimum[0] || modelPoint[0] > maximum[0] || modelPoint[2] < minimum[2] || modelPoint[2] > maximum[2])
				continue;
			if (matchedFloor)
				return null;
			matchedFloor = floor;
		}
		return matchedFloor;
	}

	private bool SgcOwnedBsDeck(BSBB_Base floor)
	{
		return floor && floor.GetType() == "BSBB_FOUND4_T1" && !floor.IsPendingDeletion() && !floor.IsDamageDestroyed() && floor.BSBB_Owner() == m_Npc.SgcTerritoryOwnerID();
	}

	private void SgcWalkBsFloor(IsuCommand cmd)
	{
		m_CmdStatus = "failed";
		vector target = ResolvePos(cmd);
		if (!SgcWorldSlot() || !FileExist("$profile:IsuSurvivor/sgc-bs-foundation.txt") || m_Npc.m_eAI_IsFightingFSM || vector.Distance(target, m_Npc.GetPosition()) > 8.0)
		{
			m_CmdDetail = "Floor walking needs a nearby clan survivor outside combat";
			return;
		}
		vector deck;
		BSBB_Base floor = SgcBsFloorSurface(target, deck);
		if (!floor || !StartWalk(deck))
		{
			float ground = GetGame().SurfaceY(target[0], target[2]);
			float road = GetGame().SurfaceRoadY3D(target[0], target[1] + 0.85, target[2], RoadSurfaceDetection.UNDER);
			m_CmdDetail = "No owned floor surface at " + target + "; roadway=" + road + ", terrain=" + ground;
			return;
		}
		m_SgcFloorWalk = true;
		m_SgcWalkFloor = floor;
		m_SgcPreciseMove = true;
		m_CmdStatus = "running";
	}

	private void SgcCheckFloorWalk(float now, float distance)
	{
		if (m_SgcWalkFloor && !m_Npc.m_eAI_IsFightingFSM && now - m_CmdStartTime <= 22.0)
		{
			if (distance < 0.8)
			{
				vector feet = m_Npc.GetPosition();
				vector contact;
				if (SgcBsFloorSurface(feet, contact) == m_SgcWalkFloor && Math.AbsFloat(contact[1] - feet[1]) <= 0.25)
				{
					m_CmdStatus = "done";
					m_CmdDetail = "Walked onto verified native clan floor";
					RestoreSpeed();
				}
			}
			return;
		}
		eAIGroup group = m_Npc.GetGroup();
		if (group)
			group.ClearWaypoints();
		m_CmdStatus = "failed";
		m_CmdDetail = "Floor surface or safe path was not reached";
		RestoreSpeed();
	}

	private void SgcPlaceBsPiece(IsuCommand cmd, bool headquarters)
	{
		if (!NpcReadyOnFoot())
			return;
		SgcBsPlacementIdentity.s_Pilot = m_Npc;
		SgcBsPlacementIdentity.s_Owner = m_Npc.SgcTerritoryOwnerID();
		SgcPlaceBsPieceOwned(cmd, headquarters);
		SgcBsPlacementIdentity.s_Pilot = null;
		SgcBsPlacementIdentity.s_Owner = "";
	}

	private void SgcPlaceBsWall(IsuCommand cmd, string kind)
	{
		if (!NpcReadyOnFoot())
			return;
		SgcBsPlacementIdentity.s_Pilot = m_Npc;
		SgcBsPlacementIdentity.s_Owner = m_Npc.SgcTerritoryOwnerID();
		SgcPlaceBsWallOwned(cmd, kind);
		SgcBsPlacementIdentity.s_Pilot = null;
		SgcBsPlacementIdentity.s_Owner = "";
	}

	private bool SgcBsExpectedEdge(IsuCommand cmd, vector position)
	{
		return Dist2D(position, Vector(cmd.bs_edge_x, 0, cmd.bs_edge_z)) <= 0.35;
	}

	private string SgcBsWallReceiver(IsuCommand cmd, string defaultReceiver)
	{
		if (cmd.action != "sgc_place_bs_planned_wall" && cmd.action != "sgc_finish_bs_planned_wall")
			return defaultReceiver;
		if (cmd.text == "North" || cmd.text == "East" || cmd.text == "South" || cmd.text == "West")
			return cmd.text;
		m_CmdDetail = "Planned wall requires a cardinal floor socket";
		return "";
	}

	private void SgcBsAttachmentSocket(string kind, out string hostClass, out string receiver, out string male, out bool reversed, out int rotation)
	{
		hostClass = "BSBB_FOUND4_T1";
		receiver = "North";
		male = "Bottom";
		reversed = false;
		rotation = 0;
		if (kind == "door")
		{
			hostClass = "BSBB_WALLDOOR_PLK";
			receiver = "Door";
			male = "Door";
		}
		else if (kind == "roof")
		{
			hostClass = "BSBB_WALL4_PLK";
			receiver = "Top";
		}
	}

	private BSBB_Pose SgcBsRoofSocketPose(BSBB_Base support, BSBB_TypeInfo roofInfo, string pieceClass, string maleName, vector expected)
	{
		BSBB_TypeInfo supportInfo = BSBB_Catalog.Info(support);
		if (!supportInfo || !roofInfo)
			return null;
		BSBB_Socket top = supportInfo.Socket("Top");
		BSBB_Socket male = roofInfo.Socket(maleName);
		if (!top || !top.IsReceiver() || !male || !male.m_Male || !top.Accepts(pieceClass, maleName))
			return null;
		for (int i = 0; i < 2; i++)
		{
			bool reverse = i == 1;
			if (reverse && (!top.m_Reverse || roofInfo.m_NoReverse))
				continue;
			BSBB_Pose pose = BSBB_Snap.Snap(support, top, male, reverse, 0);
			if (!pose)
				continue;
			BSBB_Compound.AdjustSnap(roofInfo, pose);
			if (vector.Distance(pose.m_Pos, expected) <= 0.25 && BSBB_Snap.DifAngle(pose.m_Yaw, 0) <= 1.0)
				return pose;
		}
		return null;
	}

	private BSBB_Pose SgcBsSupportedRoof(IsuCommand cmd, BSBB_Base anchor, string pieceClass, BSBB_Territory territory, out BSBB_Base otherSupport)
	{
		otherSupport = null;
		vector expected = Vector(cmd.bs_edge_x, cmd.bs_roof_y, cmd.bs_edge_z);
		vector anchorPos = anchor.GetPosition();
		vector floorPos = Vector(cmd.bs_edge_x, anchorPos[1], cmd.bs_edge_z);
		vector otherPos = Vector(cmd.bs_roof_other_x, anchorPos[1], cmd.bs_roof_other_z);
		string owner = m_Npc.SgcTerritoryOwnerID();
		if (anchor.BSBB_Owner() != owner || Math.AbsFloat(expected[1] - anchorPos[1] - 3.0) > 0.25)
			return null;
		if (Math.AbsFloat(Dist2D(anchorPos, floorPos) - 2.0) > 0.25 || Math.AbsFloat(Dist2D(otherPos, floorPos) - 2.0) > 0.25 || Math.AbsFloat(Dist2D(anchorPos, otherPos) - 2.8284) > 0.25)
			return null;
		BSBB_TypeInfo roofInfo = BSBB_Catalog.InfoClass(pieceClass);
		BSBB_Pose pose = SgcBsRoofSocketPose(anchor, roofInfo, pieceClass, cmd.bs_roof_male, expected);
		if (!pose)
			return null;
		array<Object> nearby = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(floorPos, 1.0, nearby, cargos);
		bool hasFloor = false;
		foreach (Object object : nearby)
		{
			BSBB_Base floor = BSBB_Base.Cast(object);
			if (floor && floor.GetType() == "BSBB_FOUND4_T1" && floor.BSBB_Owner() == owner && vector.Distance(floor.GetPosition(), floorPos) <= 0.25 && SgcCanUseBsPiece(floor, territory, false))
			{
				hasFloor = true;
				break;
			}
		}
		if (!hasFloor)
			return null;
		nearby.Clear();
		cargos.Clear();
		GetGame().GetObjectsAtPosition3D(otherPos, 1.0, nearby, cargos);
		foreach (Object neighbour : nearby)
		{
			BSBB_Base wall = BSBB_Base.Cast(neighbour);
			if (!wall || (wall.GetType() != "BSBB_WALL4_PLK" && wall.GetType() != "BSBB_WALLDOOR_PLK"))
				continue;
			if (wall.BSBB_Owner() != owner || vector.Distance(wall.GetPosition(), otherPos) > 0.25 || !SgcCanUseBsPiece(wall, territory, false))
				continue;
			if (SgcBsRoofSocketPose(wall, roofInfo, pieceClass, cmd.bs_roof_other_male, expected))
			{
				otherSupport = wall;
				return pose;
			}
		}
		return null;
	}

	private void SgcPlaceBsWallOwned(IsuCommand cmd, string kind)
	{
		m_CmdStatus = "failed";
		vector site = ResolvePos(cmd);
		string owner = m_Npc.SgcTerritoryOwnerID();
		string hostClass, receiverName, maleName;
		bool reversed;
		int rotation;
		SgcBsAttachmentSocket(kind, hostClass, receiverName, maleName, reversed, rotation);
		if (kind == "roof")
			maleName = cmd.bs_roof_male;
		receiverName = SgcBsWallReceiver(cmd, receiverName);
		if (receiverName == "")
			return;
		if (!SgcWorldSlot() || owner.IndexOf("sgc:sgc-squad-") != 0 || !FileExist("$profile:IsuSurvivor/sgc-bs-foundation.txt") || m_Npc.m_eAI_IsFightingFSM || vector.Distance(site, m_Npc.GetPosition()) > 5.0 || cmd.text != receiverName)
		{
			m_CmdDetail = "Clan construction requires a nearby builder and the supported host socket";
			return;
		}

		BSBB_Territory territory = BSBB_Territory.Get();
		BSBB_ConfigData settings = BSBB_Config.Get();
		if (!territory || !settings || !settings.Placement || !settings.Placement.WorldCollision)
		{
			m_CmdDetail = "Native wall placement requires BS world collision checks";
			return;
		}

		string expected = "BSBB_WALL4_FR";
		string finished = "BSBB_WALL4_PLK";
		string holo = "BSBB_WALL4_HOLO";
		if (kind == "window")
		{
			expected = "BSBB_WALLWIN_FR";
			finished = "BSBB_WALLWIN_PLK";
			holo = "BSBB_WALLWIN_HOLO";
		}
		else if (kind == "doorway")
		{
			expected = "BSBB_WALLDOOR_FR";
			finished = "BSBB_WALLDOOR_PLK";
			holo = "BSBB_WALLDOOR_HOLO";
		}
		else if (kind == "door")
		{
			expected = "BSBB_DOOR1_T1";
			finished = expected;
			holo = "BSBB_DOOR1_HOLO";
		}
		else if (kind == "roof")
		{
			expected = "BSBB_FLATROOF4_FR";
			finished = "BSBB_FLATROOF4_T1";
			holo = "BSBB_FLATROOF4_HOLO";
		}

		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 3.0, objects, cargos);
		BSBB_Base host;
		bool plannedWall = cmd.action.IndexOf("sgc_place_bs_planned_") == 0;
		float supportTolerance = 0.35;
		if (plannedWall)
			supportTolerance = 0.25;
		foreach (Object object : objects)
		{
			BSBB_Base candidate = BSBB_Base.Cast(object);
			if (candidate && candidate.GetType() == hostClass && Dist2D(candidate.GetPosition(), site) <= 0.35 && SgcCanUseBsPiece(candidate, territory, false))
			{
				vector candidatePosition = candidate.GetPosition();
				if ((plannedWall || kind == "door") && Math.AbsFloat(candidatePosition[1] - site[1]) > supportTolerance)
					continue;
				host = candidate;
				break;
			}
		}
		if (!host)
		{
			m_CmdDetail = "Native snap placement requires the owned finished host";
			return;
		}

		BSBB_TypeInfo hostInfo = BSBB_Catalog.Info(host);
		BSBB_TypeInfo pieceInfo = BSBB_Catalog.InfoClass(holo);
		if (!hostInfo || !pieceInfo)
		{
			m_CmdDetail = "Native wall and floor socket metadata is unavailable";
			return;
		}
		BSBB_Socket receiver = hostInfo.Socket(receiverName);
		BSBB_Socket male = pieceInfo.Socket(maleName);
		if (!receiver || !male || !receiver.IsReceiver() || !receiver.Accepts(holo, maleName) || !male.m_Male)
		{
			m_CmdDetail = "The finished host does not expose the required compatible snap socket";
			return;
		}
		BSBB_Base roofSupport;
		BSBB_Pose preview;
		if (kind == "roof")
			preview = SgcBsSupportedRoof(cmd, host, holo, territory, roofSupport);
		else
			preview = BSBB_Snap.Snap(host, receiver, male, reversed, rotation);
		if (!preview)
		{
			m_CmdDetail = "Native floor-to-wall snap pose could not be calculated";
			if (kind == "roof")
				m_CmdDetail = "Roof requires two aligned owned wall tops and the finished floor";
			return;
		}
		if (kind != "roof")
			BSBB_Compound.AdjustSnap(pieceInfo, preview);
		if (plannedWall && !SgcBsExpectedEdge(cmd, preview.m_Pos))
		{
			m_CmdDetail = "Native snap is outside the planned exterior edge";
			return;
		}
		bool freeSite = SgcBsOutsideAllowed(territory, preview.m_Pos) && territory.CanBuild(m_Npc, preview.m_Pos);
		if (!territory.IsMember(m_Npc, preview.m_Pos) && !freeSite)
		{
			m_CmdDetail = "The snapped wall site is outside the builder's authorized territory";
			return;
		}

		objects.Clear();
		cargos.Clear();
		GetGame().GetObjectsAtPosition3D(preview.m_Pos, 1.0, objects, cargos);
		foreach (Object nearby : objects)
		{
			BSBB_Base existing = BSBB_Base.Cast(nearby);
			if (existing && (existing.GetType() == expected || existing.GetType() == finished) && Dist2D(existing.GetPosition(), preview.m_Pos) <= 0.35 && SgcCanUseBsPiece(existing, territory, false))
			{
				vector existingPosition = existing.GetPosition();
				if (Math.AbsFloat(existingPosition[1] - preview.m_Pos[1]) > 0.25)
					continue;
				vector existingAngles = existing.GetOrientation();
				if ((kind == "roof") && BSBB_Snap.DifAngle(existingAngles[0], preview.m_Yaw) > 1.0)
					continue;
				SgcNoteBsWallBuildPose(existing, host, receiverName, maleName, roofSupport, cmd.bs_roof_other_male);
				m_CmdStatus = "done";
				m_CmdDetail = "Already connected native " + existing.GetType();
				return;
			}
		}

		ItemBase blueprint = BSBB_Blueprint.Cast(m_Npc.GetEntityInHands());
		if (!blueprint)
		{
			array<EntityAI> items = new array<EntityAI>();
			m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
			foreach (EntityAI item : items)
			{
				BSBB_Blueprint candidateBlueprint = BSBB_Blueprint.Cast(item);
				if (candidateBlueprint && !candidateBlueprint.IsRuined())
				{
					blueprint = candidateBlueprint;
					break;
				}
			}
		}
		if (!blueprint || blueprint.IsRuined() || !SgcHoldBsItem(blueprint))
		{
			m_CmdDetail = "Clan wall placement requires an intact blueprint and room to stow the held item";
			return;
		}

		BSBB_PlaceRequest request = new BSBB_PlaceRequest();
		request.FromPose(holo, preview, BSBB_PlaceRequest.MODE_SNAP);
		if (!request.m_Host || !BSBB_Construction.WaitPlace(m_Npc))
		{
			m_CmdDetail = "Native BS wall placement cooldown is active or its snap request is invalid";
			return;
		}

		array<ref BSBB_CostItem> bill = BSBB_Materials.CostOf(expected);
		array<ItemBase> materialSources = new array<ItemBase>();
		array<ItemBase> groundSources = new array<ItemBase>();
		array<ref IsuBuildMaterialUse> materialUse = new array<ref IsuBuildMaterialUse>();
		if (freeSite)
		{
			SgcBsSupplyScope.Actor = m_Npc;
			SgcBsSupplyScope.Owner = owner;
			SgcBsSupplyScope.Site = site;
		}
		if (!SgcObserveBsCost(bill, materialSources, groundSources, materialUse))
		{
			SgcBsSupplyScope.Actor = null;
			SgcBsSupplyScope.Owner = "";
			m_CmdDetail = "Native wall placement requires a configured material bill";
			return;
		}
		if (!SgcBsSupplyCovers(bill, materialSources, site, freeSite))
		{
			SgcBsSupplyScope.Actor = null;
			SgcBsSupplyScope.Owner = "";
			m_CmdDetail = "Native wall bill needs authorized clan supplies in range";
			return;
		}

		string reason;
		BSBB_Base piece = BSBB_Construction.PlaceServer(m_Npc, blueprint, request, reason, false);
		SgcBsSupplyScope.Actor = null;
		SgcBsSupplyScope.Owner = "";
		if (!piece)
		{
			m_CmdDetail = "Native BS wall placement rejected: " + reason;
			return;
		}
		vector piecePosition = piece.GetPosition();
		vector pieceAngles = piece.GetOrientation();
		bool wrongHeading = (kind == "roof") && BSBB_Snap.DifAngle(pieceAngles[0], preview.m_Yaw) > 1.0;
		if (piece.GetType() != expected || Dist2D(piecePosition, preview.m_Pos) > 0.35 || Math.AbsFloat(piecePosition[1] - preview.m_Pos[1]) > 0.25 || wrongHeading)
		{
			m_CmdDetail = "Native BS placement outcome unconfirmed: piece did not match the calculated socket pose";
			return;
		}
		if (freeSite && piece.BSBB_Owner() == "" && !piece.SgcBindNewBsPieceOwner(owner))
		{
			m_CmdDetail = "Native BS wall placement outcome unconfirmed: clan ownership could not be bound";
			return;
		}
		if (!SgcCanUseBsPiece(piece, territory, false))
		{
			m_CmdDetail = "Native BS placement outcome unconfirmed: current clan permission could not be verified";
			return;
		}
		if (!SgcVerifyBsCost(bill, materialSources, groundSources, materialUse))
			return;
		SgcNoteBsWallBuildPose(piece, host, receiverName, maleName, roofSupport, cmd.bs_roof_other_male);
		m_CmdStatus = "done";
		m_CmdDetail = "Placed native " + piece.GetType() + " at " + piece.GetPosition();
	}

	private void SgcFinishBsWall(IsuCommand cmd, string kind)
	{
		if (!NpcReadyOnFoot())
			return;
		SgcBsPlacementIdentity.s_Pilot = m_Npc;
		SgcBsPlacementIdentity.s_Owner = m_Npc.SgcTerritoryOwnerID();
		SgcFinishBsWallOwned(cmd, kind);
		SgcBsPlacementIdentity.s_Pilot = null;
		SgcBsPlacementIdentity.s_Owner = "";
	}

	private void SgcFinishBsWallOwned(IsuCommand cmd, string kind)
	{
		m_CmdStatus = "failed";
		vector site = ResolvePos(cmd);
		string owner = m_Npc.SgcTerritoryOwnerID();
		if (!SgcWorldSlot() || owner.IndexOf("sgc:sgc-squad-") != 0 || !FileExist("$profile:IsuSurvivor/sgc-bs-foundation.txt") || m_Npc.m_eAI_IsFightingFSM || vector.Distance(site, m_Npc.GetPosition()) > 5.0)
		{
			m_CmdDetail = "Clan wall finishing requires a nearby builder out of combat";
			return;
		}

		BSBB_Territory territory = BSBB_Territory.Get();
		if (!territory)
			return;
		string hostClass, receiverName, maleName;
		bool reversed;
		int rotation;
		SgcBsAttachmentSocket(kind, hostClass, receiverName, maleName, reversed, rotation);
		if (kind == "roof")
			maleName = cmd.bs_roof_male;
		receiverName = SgcBsWallReceiver(cmd, receiverName);
		if (receiverName == "")
			return;
		bool vertical = kind == "roof";
		bool plannedWall = cmd.action.IndexOf("sgc_finish_bs_planned_") == 0;
		float supportTolerance = 0.35;
		if (plannedWall)
			supportTolerance = 0.25;
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 3.0, objects, cargos);
		BSBB_Base host;
		foreach (Object object : objects)
		{
			BSBB_Base candidate = BSBB_Base.Cast(object);
			if (candidate && candidate.GetType() == hostClass && Dist2D(candidate.GetPosition(), site) <= 0.35 && SgcCanUseBsPiece(candidate, territory, false))
			{
				vector supportPosition = candidate.GetPosition();
				if ((plannedWall || vertical) && Math.AbsFloat(supportPosition[1] - site[1]) > supportTolerance)
					continue;
				host = candidate;
				break;
			}
		}
		if (!host)
		{
			m_CmdDetail = "Native finishing requires the owned finished support";
			return;
		}

		string frameClass = "BSBB_WALL4_FR";
		string finishedClass = "BSBB_WALL4_PLK";
		BSBB_Base roofSupport;
		if (kind == "window")
		{
			frameClass = "BSBB_WALLWIN_FR";
			finishedClass = "BSBB_WALLWIN_PLK";
		}
		else if (kind == "doorway")
		{
			frameClass = "BSBB_WALLDOOR_FR";
			finishedClass = "BSBB_WALLDOOR_PLK";
		}
		else if (kind == "roof")
		{
			frameClass = "BSBB_FLATROOF4_FR";
			finishedClass = "BSBB_FLATROOF4_T1";
			BSBB_Pose roof = SgcBsSupportedRoof(cmd, host, finishedClass, territory, roofSupport);
			if (!roof)
			{
				m_CmdDetail = "Roof requires two aligned owned wall tops and the finished floor";
				return;
			}
			objects.Clear();
			cargos.Clear();
			GetGame().GetObjectsAtPosition3D(roof.m_Pos, 1.0, objects, cargos);
		}
		BSBB_Base frame;
		BSBB_Base finished;
		BSBB_TypeInfo hostInfo;
		BSBB_TypeInfo pieceInfo;
		BSBB_Socket receiver;
		BSBB_Socket male;
		BSBB_Pose preview;
		foreach (Object pieceObject : objects)
		{
			BSBB_Base candidatePiece = BSBB_Base.Cast(pieceObject);
			if (!candidatePiece || (candidatePiece.GetType() != frameClass && candidatePiece.GetType() != finishedClass) || !SgcCanUseBsPiece(candidatePiece, territory, candidatePiece.GetType() == frameClass))
				continue;
			hostInfo = BSBB_Catalog.Info(host);
			pieceInfo = BSBB_Catalog.Info(candidatePiece);
			if (!hostInfo || !pieceInfo)
				continue;
			receiver = hostInfo.Socket(receiverName);
			male = pieceInfo.Socket(maleName);
			if (!receiver || !male || !receiver.IsReceiver() || !male.m_Male)
				continue;
			if (kind == "roof")
				preview = SgcBsSupportedRoof(cmd, host, candidatePiece.GetType(), territory, roofSupport);
			else
				preview = BSBB_Snap.Snap(host, receiver, male, reversed, rotation);
			if (!preview)
				continue;
			if (kind != "roof")
				BSBB_Compound.AdjustSnap(pieceInfo, preview);
			vector candidatePosition = candidatePiece.GetPosition();
			if (Dist2D(candidatePosition, preview.m_Pos) > 0.35 || Math.AbsFloat(candidatePosition[1] - preview.m_Pos[1]) > 0.25)
				continue;
			if (plannedWall && (!SgcBsExpectedEdge(cmd, preview.m_Pos) || !SgcBsExpectedEdge(cmd, candidatePosition)))
			{
				m_CmdDetail = "Native snap is outside the planned exterior edge";
				return;
			}
			vector candidateAngles = candidatePiece.GetOrientation();
			if (vertical && BSBB_Snap.DifAngle(candidateAngles[0], preview.m_Yaw) > 1.0)
				continue;
			if (candidatePiece.GetType() == finishedClass)
				finished = candidatePiece;
			else
				frame = candidatePiece;
		}
		if (finished)
		{
			SgcNoteBsWallBuildPose(finished, host, receiverName, maleName, roofSupport, cmd.bs_roof_other_male);
			m_CmdStatus = "done";
			m_CmdDetail = "Owned " + kind + " is finished";
			return;
		}
		if (!frame)
		{
			m_CmdDetail = "No owned native wall frame is connected to the planned floor socket";
			return;
		}

		ItemBase hammer;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI item : items)
		{
			ItemBase candidateHammer = ItemBase.Cast(item);
			if (candidateHammer && candidateHammer.GetType() == "Hammer" && !candidateHammer.IsRuined())
			{
				hammer = candidateHammer;
				break;
			}
		}
		if (!hammer || !SgcHoldBsItem(hammer))
		{
			m_CmdDetail = "Native wall finishing requires an intact hammer and room to stow the held item";
			return;
		}

		array<ref BSBB_CostItem> bill = BSBB_Materials.CostOf(finishedClass);
		array<ItemBase> materialSources = new array<ItemBase>();
		array<ItemBase> groundSources = new array<ItemBase>();
		array<ref IsuBuildMaterialUse> materialUse = new array<ref IsuBuildMaterialUse>();
		bool strict = !territory.IsMember(m_Npc, frame.GetPosition()) && SgcBsOutsideAllowed(territory, frame.GetPosition());
		if (strict)
		{
			SgcBsSupplyScope.Actor = m_Npc;
			SgcBsSupplyScope.Owner = owner;
			SgcBsSupplyScope.Site = site;
		}
		if (!SgcObserveBsCost(bill, materialSources, groundSources, materialUse))
		{
			SgcBsSupplyScope.Actor = null;
			SgcBsSupplyScope.Owner = "";
			m_CmdDetail = "Native wall finishing requires a configured material bill";
			return;
		}
		if (!SgcBsSupplyCovers(bill, materialSources, site, strict))
		{
			SgcBsSupplyScope.Actor = null;
			SgcBsSupplyScope.Owner = "";
			m_CmdDetail = "Native wall upgrade bill needs authorized clan supplies in range";
			return;
		}
		vector framePosition = frame.GetPosition();
		bool upgraded = BSBB_Jobs.Upgrade(m_Npc, frame, hammer, finishedClass);
		SgcBsSupplyScope.Actor = null;
		SgcBsSupplyScope.Owner = "";
		if (!upgraded)
		{
			m_CmdDetail = "Native BS wall upgrade was denied";
			return;
		}

		array<Object> replacements = new array<Object>();
		GetGame().GetObjectsAtPosition3D(framePosition, 3.0, replacements, cargos);
		foreach (Object replacement : replacements)
		{
			BSBB_Base upgradedPiece = BSBB_Base.Cast(replacement);
			if (!upgradedPiece || upgradedPiece.GetType() != finishedClass || Dist2D(upgradedPiece.GetPosition(), framePosition) > 0.35 || !SgcCanUseBsPiece(upgradedPiece, territory, false))
				continue;
			hostInfo = BSBB_Catalog.Info(host);
			pieceInfo = BSBB_Catalog.Info(upgradedPiece);
			if (!hostInfo || !pieceInfo)
				continue;
			receiver = hostInfo.Socket(receiverName);
			male = pieceInfo.Socket(maleName);
			if (!receiver || !male || !receiver.IsReceiver() || !male.m_Male)
				continue;
			if (kind == "roof")
				preview = SgcBsSupportedRoof(cmd, host, finishedClass, territory, roofSupport);
			else
				preview = BSBB_Snap.Snap(host, receiver, male, reversed, rotation);
			if (!preview)
				continue;
			if (kind != "roof")
				BSBB_Compound.AdjustSnap(pieceInfo, preview);
			vector upgradedPosition = upgradedPiece.GetPosition();
			if (Dist2D(upgradedPosition, preview.m_Pos) > 0.35 || Math.AbsFloat(upgradedPosition[1] - preview.m_Pos[1]) > 0.25)
				continue;
			vector upgradedAngles = upgradedPiece.GetOrientation();
			if (vertical && BSBB_Snap.DifAngle(upgradedAngles[0], preview.m_Yaw) > 1.0)
				continue;
			if (!SgcVerifyBsCost(bill, materialSources, groundSources, materialUse))
				return;
			SgcNoteBsWallBuildPose(upgradedPiece, host, receiverName, maleName, roofSupport, cmd.bs_roof_other_male);
			m_CmdStatus = "done";
			m_CmdDetail = "Native BS " + kind + " upgrade completed";
			return;
		}
		m_CmdDetail = "Native BS wall upgrade outcome unconfirmed";
	}

	private void SgcOperateBsDoor(IsuCommand cmd, bool open)
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		vector site = ResolvePos(cmd);
		string owner = m_Npc.SgcTerritoryOwnerID();
		if (!SgcWorldSlot() || owner.IndexOf("sgc:sgc-squad-") != 0 || !FileExist("$profile:IsuSurvivor/sgc-bs-foundation.txt") || m_Npc.m_eAI_IsFightingFSM || vector.Distance(site, m_Npc.GetPosition()) > 2.25)
		{
			m_CmdDetail = "Door operation requires a nearby clan survivor out of combat";
			return;
		}
		BSBB_Territory territory = BSBB_Territory.Get();
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 1.0, objects, cargos);
		foreach (Object object : objects)
		{
			BSBB_DoorBase door = BSBB_DoorBase.Cast(object);
			if (!door || door.GetType() != "BSBB_DOOR1_T1" || door.BSBB_Owner() != owner || vector.Distance(site, door.GetPosition()) > 0.35)
				continue;
			SgcBsPlacementIdentity.s_Pilot = m_Npc;
			SgcBsPlacementIdentity.s_Owner = owner;
			SgcOperateOwnedBsDoor(door, territory, open);
			SgcBsPlacementIdentity.s_Pilot = null;
			SgcBsPlacementIdentity.s_Owner = "";
			return;
		}
		m_CmdDetail = "No matching clan-owned door at the requested position";
	}

	private void SgcOperateOwnedBsDoor(BSBB_DoorBase door, BSBB_Territory territory, bool open)
	{
		if (!SgcCanUseBsPiece(door, territory, false) || (open && !door.BSBB_CanOpen(m_Npc)))
		{
			m_CmdDetail = "Native BS door permission denied";
			return;
		}
		if (open != door.BSBB_IsOpened())
		{
			string reason;
			if (open)
				reason = door.BSBB_ReasonNoOpen();
			else
				reason = door.BSBB_ReasonNoClose();
			if (reason != "")
			{
				m_CmdDetail = "Native BS door operation denied: " + reason;
				return;
			}
			if (open)
			{
				door.BSBB_Open();
				BSBB_CodelockServer.ToOpen(door, m_Npc);
			}
			else
				door.BSBB_Close();
		}
		if (door.BSBB_IsOpened() != open)
		{
			m_CmdDetail = "Native BS door state change unconfirmed";
			return;
		}
		SgcNoteBsBuildPose(door);
		m_CmdStatus = "done";
		if (open)
			m_CmdDetail = "Native clan door is open";
		else
			m_CmdDetail = "Native clan door is closed";
	}

	private void SgcPlaceBsPieceOwned(IsuCommand cmd, bool headquarters)
	{
		m_CmdStatus = "failed";
		vector site = ResolvePos(cmd);
		ExpansionTerritoryModule territories;
		CF_Modules<ExpansionTerritoryModule>.Get(territories);
		string owner = m_Npc.SgcTerritoryOwnerID();
		bool clanBuilder = SgcWorldSlot() && owner.IndexOf("sgc:sgc-squad-") == 0;
		bool clanHq = headquarters && clanBuilder;
		if ((!clanBuilder && m_Id != "viktor") || !FileExist("$profile:IsuSurvivor/sgc-bs-foundation.txt") || owner == "" || vector.Distance(m_Npc.GetPosition(), site) > 5.0 || m_Npc.m_eAI_IsFightingFSM)
		{
			m_CmdDetail = "BS placement requires an eligible survivor out of combat and within 5 m";
			return;
		}

		BSBB_Territory territory = BSBB_Territory.Get();
		bool nativeBs = BSBB_TerritoryBS.Cast(territory) != null;
		if (!territory)
			return;
		bool freeFoundation = !headquarters && SgcBsOutsideAllowed(territory, site) && territory.CanBuild(m_Npc, site);
		if (clanBuilder && !headquarters && (!nativeBs || (!freeFoundation && !territory.IsMember(m_Npc, site))))
		{
			m_CmdDetail = "Clan foundations require the group's own native BS territory";
			return;
		}
		bool ownsExpansionSite = territories && territories.SgcOwnsSite(owner, site);
		bool approvedHqSite = headquarters && nativeBs && Dist2D(site, "3874.5 0 6787.5") <= 0.5;
		if (clanHq)
		{
			vector ground;
			BSBB_ConfigData settings = BSBB_Config.Get();
			if (!nativeBs || !settings || !settings.Placement || !settings.Placement.WorldCollision || !territories || m_Npc.Expansion_IsInSafeZone() || !SgcSpawnClearance.GroundAt(site, ground))
			{
				m_CmdDetail = "Clan headquarters needs dry ground and native BS world collision checks";
				return;
			}
			site = ground;
			if (territory.IsMember(m_Npc, site))
			{
				m_CmdStatus = "done";
				m_CmdDetail = "Existing native clan territory covers this site";
				return;
			}
			approvedHqSite = !territories.IsInTerritoryOrPerimeter(site, GetExpansionSettings().GetTerritory().TerritorySize, GetExpansionSettings().GetTerritory().TerritoryPerimeterSize) && SgcSpawnClearance.BodyClear(site, m_Npc) && SgcSpawnClearance.CanExit(site, m_Npc);
			if (!approvedHqSite)
			{
				m_CmdDetail = "Clan headquarters site is obstructed or overlaps an Expansion territory";
				return;
			}
		}
		if (!freeFoundation && !ownsExpansionSite && !approvedHqSite && !territory.IsMember(m_Npc, site))
		{
			m_CmdDetail = "BS placement requires the designated HQ site or Viktor's own territory";
			return;
		}
		if (!headquarters && !freeFoundation && !territory.IsMember(m_Npc, site))
		{
			m_CmdDetail = "Build a native BS headquarters before laying the foundation";
			return;
		}
		string expected = "BSBB_FOUND4_FR";
		string holo = "BSBB_FOUND4_HOLO";
		if (headquarters)
		{
			expected = "BSBB_HQ_T1";
			holo = "BSBB_HQ_HOLO";
		}

		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 3.0, objects, cargos);
		foreach (Object nearby : objects)
		{
			if (!nearby || Dist2D(site, nearby.GetPosition()) > 0.65)
				continue;
			if ((nearby.GetType() == expected || (!headquarters && nearby.GetType() == "BSBB_FOUND4_T1")) && SgcCanUseBsPiece(BSBB_Base.Cast(nearby), territory, false))
			{
				m_CmdStatus = "done";
				m_CmdDetail = "Already placed native " + nearby.GetType();
				return;
			}
		}

		ItemBase blueprint = BSBB_Blueprint.Cast(m_Npc.GetEntityInHands());
		if (!blueprint)
		{
			array<EntityAI> items = new array<EntityAI>();
			m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
			foreach (EntityAI item : items)
			{
				BSBB_Blueprint candidate = BSBB_Blueprint.Cast(item);
				if (candidate && !candidate.IsRuined())
				{
					blueprint = candidate;
					break;
				}
			}
		}
		if (!blueprint || blueprint.IsRuined() || !SgcHoldBsItem(blueprint))
		{
			m_CmdDetail = "Viktor needs an intact blueprint and room to stow his held item";
			return;
		}

		BSBB_PlaceRequest request = new BSBB_PlaceRequest();
		request.m_Holo = holo;
		request.m_Mode = BSBB_PlaceRequest.MODE_FREE;
		request.m_Pos = site;
		request.m_Yaw = 0;
		if (!headquarters && !SgcConfigureBsFoundation(request, cmd.text, cmd.y, territory, freeFoundation))
			return;
		if (!BSBB_Construction.WaitPlace(m_Npc))
		{
			m_CmdDetail = "BS placement cooldown is active";
			return;
		}
		array<ref BSBB_CostItem> bill;
		array<ItemBase> materialSources;
		array<ItemBase> groundSources;
		array<ref IsuBuildMaterialUse> materialUse;
		bool strict = freeFoundation && cmd.target == "clan_supply";
		if (clanBuilder)
		{
			bill = BSBB_Materials.CostOf(expected);
			materialSources = new array<ItemBase>();
			groundSources = new array<ItemBase>();
			materialUse = new array<ref IsuBuildMaterialUse>();
			if (strict)
			{
				SgcBsSupplyScope.Actor = m_Npc;
				SgcBsSupplyScope.Owner = owner;
				SgcBsSupplyScope.Site = site;
			}
			bool observed = SgcObserveBsCost(bill, materialSources, groundSources, materialUse);
			bool funded = observed && SgcBsSupplyCovers(bill, materialSources, site, strict);
			if (!funded)
			{
				SgcBsSupplyScope.Actor = null;
				SgcBsSupplyScope.Owner = "";
				m_CmdDetail = "Native placement bill has insufficient eligible material";
				return;
			}
		}
		string reason;
		BSBB_Base foundation = BSBB_Construction.PlaceServer(m_Npc, blueprint, request, reason, false);
		SgcBsSupplyScope.Actor = null;
		SgcBsSupplyScope.Owner = "";
		if (!foundation)
		{
			m_CmdDetail = "BS placement rejected: " + reason;
			return;
		}

		if (foundation.GetType() != expected)
		{
			m_CmdDetail = "Native BS placement outcome unconfirmed: unexpected class " + foundation.GetType();
			return;
		}
		if (freeFoundation && (!foundation.SgcBindNewBsPieceOwner(owner) || !SgcCanUseBsPiece(foundation, territory, false)))
		{
			m_CmdDetail = "Native BS placement outcome unconfirmed: clan ownership or current permission";
			return;
		}
		if (Dist2D(foundation.GetPosition(), site) > 0.3)
		{
			m_CmdDetail = "BS reported a position outside the planned grid: " + foundation.GetPosition();
			return;
		}
		if (clanBuilder && !SgcVerifyBsCost(bill, materialSources, groundSources, materialUse))
			return;
		SgcNoteBsBuildPose(foundation);
		m_CmdStatus = "done";
		m_CmdDetail = "Placed native " + foundation.GetType() + " at " + foundation.GetPosition();
	}

	private bool SgcConfigureBsFoundation(BSBB_PlaceRequest request, string mode, float expectedFloor, BSBB_Territory territory, bool freeFoundation)
	{
		BSBB_ConfigData settings = BSBB_Config.Get();
		if (!settings || !settings.Placement || !settings.Placement.WorldCollision)
		{
			m_CmdDetail = "Foundation placement requires BS world collision checks";
			return false;
		}

		vector site = request.m_Pos;
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 5.5, objects, cargos);
		vector hostPosition;
		float hostYaw = 0;
		foreach (Object object : objects)
		{
			if (!object || (object.GetType() != "BSBB_FOUND4_FR" && object.GetType() != "BSBB_FOUND4_T1"))
				continue;

			if (Math.AbsFloat(Dist2D(site, object.GetPosition()) - 4.0) > 0.3)
				continue;
			BSBB_TypeInfo hostInfo = BSBB_Catalog.Info(object);
			BSBB_TypeInfo pieceInfo = BSBB_Catalog.InfoClass("BSBB_FOUND4_FR");
			if (!hostInfo || !pieceInfo)
				continue;
			TStringArray sides = {"East", "North", "West", "South"};
			TStringArray opposites = {"West", "South", "East", "North"};
			string receiver = "";
			string male = "";
			for (int i = 0; i < sides.Count(); i++)
			{
				BSBB_Socket incoming = hostInfo.Socket(sides[i]);
				BSBB_Socket outgoing = pieceInfo.Socket(opposites[i]);
				if (!incoming || !outgoing || !incoming.IsReceiver() || !incoming.Accepts(request.m_Holo, opposites[i]) || !outgoing.m_Male)
					continue;

				BSBB_Pose preview = BSBB_Snap.Snap(object, incoming, outgoing, false, 0);
				if (!preview)
					continue;
				BSBB_Compound.AdjustSnap(pieceInfo, preview);
				if (Dist2D(preview.m_Pos, site) <= 0.25)
				{
					receiver = sides[i];
					male = opposites[i];
					break;
				}
			}
			if (receiver == "")
				continue;

			vector position = object.GetPosition();
			if (!SgcCanUseBsPiece(BSBB_Base.Cast(object), territory, false))
			{
				m_CmdDetail = "A neighboring foundation is outside the builder's territory";
				return false;
			}
			vector angles = object.GetOrientation();
			if (request.m_Host)
			{
				float yawDelta = angles[0] - hostYaw;
				float angularError = Math.AbsFloat(yawDelta - Math.Round(yawDelta / 90.0) * 90.0);
				if (Math.AbsFloat(position[1] - hostPosition[1]) > 0.08 || angularError > 1.0)
				{
					m_CmdDetail = "Adjacent foundations differ in height or heading; align the existing frames first";
					return false;
				}
			}
			if (!request.m_Host)
			{
				request.m_Host = object;
				request.m_Receiver = receiver;
				request.m_Male = male;
				hostPosition = position;
				hostYaw = angles[0];
			}
		}

		if (request.m_Host)
		{
			request.m_Mode = BSBB_PlaceRequest.MODE_SNAP;
			request.m_Pos[1] = hostPosition[1];
			return true;
		}
		if (mode == "snap" || mode == "snap_northeast")
		{
			m_CmdDetail = "No compatible owned foundation is adjacent to the planned site";
			return false;
		}

		BSBB_TypeInfo info = BSBB_Catalog.InfoClass(request.m_Holo);
		float baseHeight;
		float minHeight;
		float maxHeight;
		if (!info || !BSBB_Placement.RangeFreeHeight(info, site, request.m_Yaw, BSBB_Placement.NO_DATA, BSBB_Placement.NO_DATA, baseHeight, minHeight, maxHeight))
		{
			m_CmdDetail = "BS could not verify a supporting surface for the foundation";
			return false;
		}
		float ground = GetGame().SurfaceY(site[0], site[2]);
		if (mode == "indoor")
		{
			if (expectedFloor <= 0 || Math.AbsFloat(baseHeight - expectedFloor) > 0.25)
			{
				m_CmdDetail = "Indoor foundations need a surveyed floor height that agrees with the BS support check";
				return false;
			}
		}
		else if (freeFoundation)
		{
			if (BSBB_Placement.WaterLow(info, site, request.m_Yaw))
			{
				m_CmdDetail = "The foundation footprint is over water";
				return false;
			}
		}
		else if (Math.AbsFloat(baseHeight - ground) > 0.35)
		{
			m_CmdDetail = "The selected outdoor site is uneven or has raised geometry; choose a clearer area";
			return false;
		}

		float raisedHeight = baseHeight + 0.15;
		if (freeFoundation && mode != "indoor" && minHeight <= maxHeight)
			raisedHeight = Math.Clamp(raisedHeight, minHeight, maxHeight);
		if (raisedHeight < minHeight || raisedHeight > maxHeight)
		{
			m_CmdDetail = "The selected site cannot support a foundation above its measured surface";
			return false;
		}
		request.m_Pos[1] = raisedHeight;
		return true;
	}

	private bool SgcHoldBsItem(ItemBase item)
	{
		if (m_Npc.GetEntityInHands() == item)
			return true;
		ItemBase held = ItemBase.Cast(m_Npc.GetEntityInHands());
		if (held)
		{
			InventoryLocation stow;
			if (!m_Npc.eAI_FindFreeInventoryLocationFor(held, 0, stow) || !m_Npc.eAI_TakeItemToLocation(held, stow))
				return false;
		}
		InventoryLocation hands;
		if (m_Npc.eAI_FindFreeInventoryLocationFor(item, FindInventoryLocationType.HANDS, hands) && hands.GetType() == InventoryLocationType.HANDS)
			m_Npc.eAI_TakeItemToLocation(item, hands);
		return m_Npc.GetEntityInHands() == item;
	}

	private void SgcDrawBsBlueprint()
	{
		if (!NpcReadyOnFoot())
			return;

		m_CmdStatus = "failed";
		if ((m_Id != "viktor" && !SgcWorldSlot()) || m_Npc.m_eAI_IsFightingFSM)
		{
			m_CmdDetail = "Blueprint drawing requires a registered survivor out of combat";
			return;
		}
		if (SgcHasBsBlueprint())
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Survivor already has a BS building blueprint";
			return;
		}

		m_SgcBlueprintPaper = ItemBase.Cast(m_Npc.GetEntityInHands());
		if (!m_SgcBlueprintPaper || !m_SgcBlueprintPaper.IsKindOf("Paper") || m_SgcBlueprintPaper.IsRuined())
		{
			m_SgcBlueprintPaper = null;
			array<EntityAI> items = new array<EntityAI>();
			m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
			foreach (EntityAI item : items)
			{
				ItemBase carried = ItemBase.Cast(item);
				if (carried && carried.IsKindOf("Paper") && !carried.IsRuined())
				{
					m_SgcBlueprintPaper = carried;
					break;
				}
			}
		}
		if (!m_SgcBlueprintPaper)
		{
			m_CmdDetail = "Survivor needs intact paper in inventory";
			return;
		}

		m_SgcBlueprintActionStarted = false;
		m_CmdStartTime = GetGame().GetTickTime();
		m_CmdStatus = "running";
		SgcUpdateBsBlueprint();
	}

	private void SgcUpdateBsBlueprint()
	{
		if (m_Npc && SgcHasBsBlueprint())
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Survivor drew a BS building blueprint";
			return;
		}
		if (!m_Npc || !m_Npc.IsAlive() || m_Npc.m_eAI_IsFightingFSM || GetGame().GetTickTime() - m_CmdStartTime > 15.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Blueprint drawing was interrupted or did not complete";
			return;
		}
		if (m_SgcBlueprintActionStarted)
			return;
		ItemBase paper = m_SgcBlueprintPaper;
		if (!paper || paper.IsRuined() || paper.GetHierarchyRoot() != m_Npc)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "The paper is unavailable";
			return;
		}
		if (!SgcHoldBsItem(paper))
			return;

		ActionBase action = ActionManagerBase.GetAction(BSBB_ActionDrawBlueprint);
		eAIActionManager manager = eAIActionManager.Cast(m_Npc.GetActionManager());
		ActionTarget target = new ActionTarget(null, null, -1, vector.Zero, -1.0);
		if (!action || !manager || manager.GetRunningAction() || !action.Can(m_Npc, target, paper))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "BS Base Building denied the native paper-to-blueprint action";
			return;
		}

		m_SgcBlueprintActionStarted = true;
		manager.PerformActionStart(action, target, paper);
	}
#endif

	private void SgcSawPlanks()
	{
		if (!NpcReadyOnFoot())
			return;
		m_CmdStatus = "failed";
		if ((!SgcWorldSlot() && m_Id != "viktor" && m_Id != "hanna") || m_Npc.IsUnconscious() || m_Npc.m_eAI_IsFightingFSM)
		{
			m_CmdDetail = "Sawing requires an available registered survivor out of combat";
			return;
		}
		CraftWoodenPlank recipe = new CraftWoodenPlank();
		array<EntityAI> inventory = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
		ItemBase log;
		ItemBase saw;
		ItemBase held = ItemBase.Cast(m_Npc.GetEntityInHands());
		foreach (EntityAI entity : inventory)
		{
			ItemBase item = ItemBase.Cast(entity);
			if (!item || item.IsRuined() || item.GetHierarchyRootPlayer() != m_Npc || item.Expansion_IsInventoryLocked())
				continue;
			if (item.GetType() == "WoodenLog" && (!log || item == held))
				log = item;
			else if ((item.GetType() == "Hacksaw" || item.GetType() == "HandSaw") && (!saw || item == held))
				saw = item;
		}
		if (!log || !saw)
		{
			m_CmdDetail = "The native recipe requires a usable saw and a real log";
			return;
		}
		if (held != log && held != saw && !SgcHoldNativeActionItem(saw))
		{
			m_CmdDetail = "Cannot ready the saw without dropping a held item";
			return;
		}
		if (!recipe.CheckRecipe(log, saw, m_Npc))
		{
			m_CmdDetail = "The native recipe rejected the held tool or log";
			return;
		}

		int logStacks;
		float logsBefore;
		float logsAfter;
		float toolHealth = saw.GetHealth("", "");
		SgcMeasureOwnedInventory("WoodenLog", "WoodenLog", logStacks, logsBefore);
		array<ItemBase> results = m_Npc.IsuPerformGroundRecipe(recipe, log, saw, "WoodenPlank");
		SgcMeasureOwnedInventory("WoodenLog", "WoodenLog", logStacks, logsAfter);
		if (logsBefore - logsAfter != 1.0)
			SgcRemoveUnpaidRecipeOutput(results);
		if (logsBefore - logsAfter == 1.0 && saw && saw.GetHealth("", "") < toolHealth && SgcGroundRecipeQuantity(results) == 4.0)
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Native saw recipe verified one consumed log, saw wear and four ground planks";
			return;
		}
		m_CmdDetail = "Native saw recipe outcome unconfirmed; observe the material before retrying";
	}

	private void CmdBuildFenceFrame(IsuCommand cmd)
	{
		if (!NpcReadyOnFoot())
			return;

		m_CmdStatus = "failed";
		vector site = ResolvePos(cmd);
		vector origin = m_Npc.GetPosition();
		if (m_Id != "viktor" || !FileExist("$profile:IsuSurvivor/sgc-fence-build.txt") || !m_Npc.IsInsideOwnTerritory() || vector.Distance(site, origin) > 3.0)
		{
			m_CmdDetail = "Fence test requires Viktor at his own construction site within 3 m";
			return;
		}

		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(site, 5.0, objects, cargos);
		Fence fence;
		foreach (Object nearby : objects)
		{
			if (vector.Distance(site, nearby.GetPosition()) <= 0.6 && Fence.CastTo(fence, nearby))
				break;
		}
		if (!fence || !fence.CanUseConstruction() || !fence.CanUseConstructionBuild())
		{
			m_CmdDetail = "No usable placed fence at the requested position";
			return;
		}

		ConstructionBase construction = ConstructionBase.Cast(fence.GetConstructionBasic());
		if (!construction)
			return;
		string partName = cmd.text;
		if (partName == "")
			partName = "base";
		if (!SgcFenceBuildParams.IsSupportedPart(partName))
		{
			m_CmdDetail = "Unknown wooden fence part: " + partName;
			return;
		}
		ConstructionPart part = construction.GetConstructionPart(partName);
		if (!part)
		{
			m_CmdDetail = "Missing fence recipe: " + partName;
			return;
		}
		if (part.IsBuilt())
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Fence part already built: " + partName;
			return;
		}
		if (!construction.HasRequiredPart(partName))
		{
			m_CmdDetail = "Build the prerequisite fence part before " + partName;
			return;
		}

		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		ItemBase tool = ItemBase.Cast(m_Npc.GetEntityInHands());
		if (!SgcFenceTool(construction, partName, tool))
		{
			foreach (EntityAI item : items)
			{
				ItemBase carried = ItemBase.Cast(item);
				if (SgcFenceTool(construction, partName, carried))
				{
					m_Npc.eAI_TakeItemToHands(carried, true);
					m_CmdDetail = "Equipping the construction tool. Retry once it is in hands.";
					return;
				}
			}
			m_CmdDetail = "No usable construction tool in inventory for " + partName;
			return;
		}

		ActionBase action = ActionManagerBase.GetAction(ActionBuildPart);
		eAIActionManager manager = eAIActionManager.Cast(m_Npc.GetActionManager());
		ActionTarget target = new ActionTarget(fence, null, -1, fence.GetPosition(), -1.0);
		if (!action || !manager || manager.GetRunningAction() || !action.Can(m_Npc, target, tool))
		{
			m_CmdDetail = "The native build action rejected this survivor, tool or target";
			return;
		}

		string materialStatus;
		for (int i = 0; i < 3; i++)
		{
			string slotName;
			float required;
			if (construction.HasMaterialsEx(partName, false, slotName, required))
				break;

			string materialType;
			if (slotName == "Material_WoodenLogs")
				materialType = "WoodenLog";
			else if (slotName == "Material_WoodenPlanks")
				materialType = "WoodenPlank";
			else if (slotName == "Material_Nails")
				materialType = "Nail";
			else
			{
				m_CmdDetail = "Unsupported native material slot " + slotName;
				return;
			}

			int slot = InventorySlots.GetSlotIdFromString(slotName);
			int acceptedMoves = 0;
			foreach (EntityAI supply : items)
			{
				ItemBase attached = ItemBase.Cast(fence.GetInventory().FindAttachment(slot));
				if (attached && attached.GetQuantity() >= required)
					break;
				ItemBase stack = ItemBase.Cast(supply);
				if (!stack || stack.GetType() != materialType || stack.IsRuined() || stack.GetHierarchyRoot() != m_Npc)
					continue;
				if (attached)
				{
					if (attached.CanBeCombined(stack) && m_Npc.ServerTakeEntityToTargetAttachmentEx(fence, stack, slot))
						acceptedMoves++;
				}
				else if (fence.GetInventory().CanAddAttachmentEx(stack, slot))
				{
					InventoryLocation destination = new InventoryLocation();
					destination.SetAttachment(fence, stack, slot);
					if (m_Npc.eAI_TakeItemToLocation(stack, destination))
						acceptedMoves++;
				}
			}

			ItemBase finalStack = ItemBase.Cast(fence.GetInventory().FindAttachment(slot));
			float quantity = 0;
			if (finalStack)
				quantity = finalStack.GetQuantity();
			materialStatus += string.Format("%1 %2/%3 attached (%4 accepted moves). ", slotName, quantity, required, acceptedMoves);
			if (quantity < required)
				break;
		}
		if (!construction.CanBuildPart(part.GetPartName(), tool, true))
		{
			m_CmdDetail = string.Format("Native construction rejected %1. %2", part.GetPartName(), materialStatus);
			return;
		}

		SgcFenceBuildParams request = new SgcFenceBuildParams();
		request.PartName = part.GetPartName();
		m_SgcBuildingFencePart = part;
		m_CmdStartTime = GetGame().GetTickTime();
		m_CmdStatus = "running";
		manager.PerformActionStart(action, target, tool, request);
	}

	private bool SgcFenceTool(ConstructionBase construction, string partName, ItemBase item)
	{
		return item && !item.IsRuined() && item.GetType() != "ExpansionAdminHammer" && construction.CanUseToolToBuildPart(partName, item);
	}

	private void SgcUpdateFenceBuild()
	{
		if (m_SgcBuildingFencePart && m_SgcBuildingFencePart.IsBuilt())
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Viktor built fence part " + m_SgcBuildingFencePart.GetPartName();
			m_SgcBuildingFencePart = null;
		}
		else if (GetGame().GetTickTime() - m_CmdStartTime > 35.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "The native action did not complete the fence part";
			m_SgcBuildingFencePart = null;
		}
	}

	private float m_SgcNextWorldSave;

	private bool SgcWorldSlot()
	{
		if (m_Id.Length() != 10 || m_Id.Substring(0, 8) != "sgcworld")
			return false;
		string suffix = m_Id.Substring(8, 2);
		string digits = "0123456789";
		int number = suffix.ToInt();
		return digits.IndexOf(suffix.Substring(0, 1)) >= 0 && digits.IndexOf(suffix.Substring(1, 1)) >= 0 && number >= 1 && number <= 47;
	}

	private string m_SgcTeam;
	private int m_SgcSubsurfaceTicks;
	private vector m_SgcLastSurfacePosition;
	private float m_SgcNextRecovery;

	private bool SgcBelowGround(vector pos)
	{
		return !GetGame().SurfaceIsHole(pos[0], pos[2]) && !GetGame().SurfaceIsSea(pos[0], pos[2]) && !GetGame().SurfaceIsPond(pos[0], pos[2]) && pos[1] < GetGame().SurfaceY(pos[0], pos[2]) - 1.5;
	}

	private void SgcRecoverBelowGround()
	{
		if (SgcPersistenceName() == "" || !m_Npc || !m_Npc.IsAlive() || m_Npc.IsInTransport() || m_Npc.IsUnconscious() || m_Following)
		{
			m_SgcSubsurfaceTicks = 0;
			return;
		}
		vector current = m_Npc.GetPosition();
		if (!SgcBelowGround(current))
		{
			m_SgcSubsurfaceTicks = 0;
			m_SgcLastSurfacePosition = current;
			return;
		}

		m_SgcSubsurfaceTicks++;
		float now = GetGame().GetTickTime();
		if (m_SgcSubsurfaceTicks < 5 || now < m_SgcNextRecovery)
			return;
		m_SgcNextRecovery = now + 30.0;
		vector recovered;
		bool found = false;
		if (m_SgcLastSurfacePosition != vector.Zero && Dist2D(current, m_SgcLastSurfacePosition) <= 18.0)
			found = SgcSpawnClearance.Find(m_SgcLastSurfacePosition, m_Npc, recovered);
		if (!found && !SgcSpawnClearance.Find(current, m_Npc, recovered))
			return;
		ReleaseClaim();
		m_Npc.SetPosition(recovered);
		CmdStop();
		m_CmdStatus = "failed";
		m_CmdDetail = "Recovered from below the terrain at " + recovered;
		m_SgcSubsurfaceTicks = 0;
		Print("[IsuSurvivor] " + m_NpcName + " " + m_CmdDetail);
	}

	private void SgcCheckSpawn(IsuCommand cmd)
	{
		m_CmdStatus = "failed";
		if (SgcPersistenceName() == "" || !m_Npc || !m_Npc.IsAlive() || m_Npc.IsInTransport() || m_Npc.m_eAI_IsFightingFSM)
		{
			m_CmdDetail = "A living on-foot survivor out of combat is required";
			return;
		}
		if (cmd.text == "probe")
		{
			vector requested = ResolvePos(cmd);
			vector selected;
			if (SgcSpawnClearance.Find(requested, null, selected))
			{
				m_CmdStatus = "done";
				m_CmdDetail = "Spawn probe " + requested + " selected " + selected;
			}
			else
			{
				m_CmdDetail = "Spawn probe found no clear place near " + requested;
			}
			return;
		}
		vector current = m_Npc.GetPosition();
		if (!SgcBelowGround(current) && SgcSpawnClearance.BodyClear(current, m_Npc))
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Current position is clear at " + current;
			return;
		}

		vector recovered;
		if (!SgcSpawnClearance.Find(current, m_Npc, recovered))
		{
			m_CmdDetail = "Current position is obstructed and no clear recovery site was found";
			return;
		}
		m_Npc.SetPosition(recovered);
		m_CmdStatus = "done";
		m_CmdDetail = "Moved the same survivor out of a collision to " + recovered;
	}

	private void SgcAssignWorldSquad(IsuCommand cmd)
	{
		m_CmdStatus = "failed";
		if (!SgcWorldSlot() || !m_Npc || !m_Npc.IsAlive() || !m_Npc.GetGroup() || m_Npc.GetGroup().GetLeader() != m_Npc || cmd.faction != "raiders" || cmd.target.IndexOf("sgc-squad-") != 0)
		{
			m_CmdDetail = "A living world-roster agent and an approved squad are required";
			return;
		}
		m_Faction = cmd.faction;
		m_Npc.GetGroup().SetFaction(CreateFactionByName(m_Faction));
		SgcApplySocial(cmd);
		m_CmdStatus = "done";
		m_CmdDetail = "Assigned " + m_Id + " to " + m_SgcTeam;
	}

	private void SgcApplySocial(IsuCommand cmd)
	{
		if (SgcWorldSlot())
		{
			m_SgcTeam = cmd.target;
			SgcSurvivorSocial.Register(m_Npc, m_Id, m_SgcTeam, cmd.faction == "raiders");
			float skill = Math.Clamp(cmd.count, 1.0, 5.0);
			m_Npc.eAI_SetAccuracy(0.18 + 0.07 * skill, 0.35 + 0.10 * skill);
			Print("[IsuSurvivor] World survivor " + m_Id + " faction " + cmd.faction + " team " + cmd.target);
		}
		else if (m_Id == "viktor" || m_Id == "birgit" || m_Id == "hanna")
		{
			m_SgcTeam = "camp";
			SgcSurvivorSocial.Register(m_Npc, m_Id, m_SgcTeam, false);
		}
	}

	private void SgcCheckpointWorldSurvivor()
	{
		float now = GetGame().GetTickTime();
		if (SgcPersistenceName() == "" || !m_Npc || !m_Npc.IsAlive() || now < m_SgcNextWorldSave)
			return;

		m_SgcNextWorldSave = now + Math.RandomFloat(100.0, 140.0);
		eAIGroup group = m_Npc.GetGroup();
		string baseName = SgcPersistenceName();
		if (!group || group.Count() != 1 || group.GetLeader() != m_Npc || group.m_BaseName != baseName || !group.m_Persist)
			return;
		float started = SgcPerformance.Begin();
		string attempt = SgcRestoreAttemptFile();
		if (FileExist(attempt))
		{
			string reason = SgcSurvivorCheckpoint.Save(group, m_Npc);
			if (reason == "" && !DeleteFile(attempt))
				reason = "marker_delete_failed";
			if (reason == "")
				Print("[SgcRestoreCheckpoint] slot=" + m_Id + " result=confirmed");
			else
				Print("[SgcRestoreCheckpoint] slot=" + m_Id + " result=retained reason=" + reason);
		}
		else
			group.Save(true);
		SgcPerformance.EndPhase(SgcPerformance.CHECKPOINT, started);
	}

	private bool SgcAnchorSlot()
	{
		return m_Id == "viktor" || m_Id == "birgit" || m_Id == "hanna";
	}

	private string SgcPersistenceName()
	{
		if (SgcWorldSlot() || SgcAnchorSlot() || m_Id == "sgcfence")
			return "SGC_" + m_Id;
		return "";
	}

	private void SgcTrackPersistentGroup(eAIGroup group, string baseName)
	{
		group.m_BaseName = baseName;
		group.m_Persist = true;
		if (eAIGroup.s_PersistentGroups.Find(group) < 0)
			eAIGroup.s_PersistentGroups.Insert(group);
	}

	private void SgcTestSaveSurvivor()
	{
		m_CmdStatus = "failed";
		string baseName = SgcPersistenceName();
		if (baseName == "" || !FileExist("$profile:IsuSurvivor/sgc-persistence-test.txt") || !m_Npc || !m_Npc.IsAlive())
		{
			m_CmdDetail = "Persistence probe requires an enabled test slot with a live survivor";
			return;
		}

		eAIGroup group = m_Npc.GetGroup();
		if (!group || group.Count() != 1 || group.GetLeader() != m_Npc || (group.m_BaseName && group.m_BaseName != baseName))
		{
			m_CmdDetail = "Only the survivor's own single-member group can be saved";
			return;
		}

		string directory = eAIGroup.GetStorageDirectory(baseName);
		if (!group.m_Persist && FileExist(directory + eAIGroup.BASENAME))
		{
			m_CmdDetail = "An existing save requires reconciliation before overwrite";
			return;
		}

		if (!group.m_Persist)
			m_Npc.m_eAI_GroupMemberID = group.m_NextGroupMemberID++;
		SgcTrackPersistentGroup(group, baseName);
		group.Save(true);
		m_CmdDetail = "Native save requested. Verify group and member files before shutdown.";
		if (FileExist(directory + eAIGroup.BASENAME) && FileExist(directory + m_Npc.m_eAI_GroupMemberID.ToString() + ".bin"))
			m_CmdStatus = "done";
	}

	private void SgcTestRestoreSurvivor(IsuCommand cmd)
	{
		m_CmdStatus = "failed";
		string baseName = SgcPersistenceName();
		if (baseName == "" || !FileExist("$profile:IsuSurvivor/sgc-persistence-test.txt") || m_Npc || m_SgcRestoreAttempted)
		{
			m_CmdDetail = "Restore requires an enabled empty test slot and a single attempt";
			return;
		}

		SgcRestoreSavedSurvivor(cmd, baseName, false);
	}

	private void SgcRestorePersistentSurvivor(IsuCommand cmd)
	{
		m_CmdStatus = "failed";
		string baseName = SgcPersistenceName();
		if ((!SgcWorldSlot() && !SgcAnchorSlot()) || baseName == "" || m_Npc || m_SgcRestoreAttempted)
		{
			m_CmdDetail = "Production restore requires an empty persistent world slot and a single attempt";
			return;
		}

		SgcRestoreSavedSurvivor(cmd, baseName, true);
	}

	private string SgcRestoreAttemptFile()
	{
		return "$profile:IsuSurvivor/sgc-restore-attempted_" + m_Id + ".txt";
	}

	private bool SgcWriteRestoreAttempt(string path, string commandId)
	{
		FileHandle handle = OpenFile(path, FileMode.WRITE);
		if (!handle)
			return false;
		FPrint(handle, commandId);
		CloseFile(handle);
		return FileExist(path);
	}

	private void SgcRestoreSavedSurvivor(IsuCommand cmd, string baseName, bool productionSafe)
	{
		m_CmdStatus = "failed";
		string path = eAIGroup.GetStorageDirectory(baseName) + eAIGroup.BASENAME;
		if (!FileExist(path))
		{
			m_CmdDetail = "No native survivor save exists";
			return;
		}
		foreach (eAIGroup existing : eAIGroup.s_PersistentGroups)
		{
			if (existing && existing.m_BaseName == baseName)
			{
				m_CmdDetail = "A group already owns this saved survivor";
				return;
			}
		}
		foreach (eAIBase existingBody : eAIBase.eAI_GetAll())
		{
			if (!existingBody)
				continue;
			eAIGroup existingBodyGroup = existingBody.GetGroup();
			if (existingBodyGroup && existingBodyGroup.m_BaseName == baseName)
			{
				m_CmdDetail = "A live body already belongs to this saved survivor";
				return;
			}
		}
		if (productionSafe)
		{
			string attemptPath = SgcRestoreAttemptFile();
			if (FileExist(attemptPath))
			{
				m_CmdDetail = "A prior native restore attempt requires operator review";
				return;
			}
			if (!SgcWriteRestoreAttempt(attemptPath, cmd.id))
			{
				m_CmdDetail = "Could not record the single production restore attempt";
				return;
			}
		}

		m_SgcRestoreAttempted = true;
		eAIGroup group;
		if (!SgcSurvivorVitals.LoadGroup(path, group) || !group || group.Count() != 1 || (group.m_BaseName && group.m_BaseName != baseName))
		{
			m_CmdDetail = "Native load incomplete. Inspect the survivor slot before retrying.";
			return;
		}

		eAIBase survivor = eAIBase.Cast(group.GetLeader());
		if (!survivor || !survivor.IsAlive() || survivor.GetGroup() != group)
		{
			m_CmdDetail = "Native load did not return the saved living survivor";
			return;
		}

		string memberPath = eAIGroup.GetStorageDirectory(baseName) + survivor.m_eAI_GroupMemberID.ToString() + ".bin";
		if (!FileExist(memberPath))
		{
			m_CmdDetail = "Native survivor member archive is missing";
			return;
		}

		SgcTrackPersistentGroup(group, baseName);
		if (SgcBelowGround(survivor.GetPosition()) || !SgcSpawnClearance.BodyClear(survivor.GetPosition(), survivor))
		{
			vector rescued;
			bool foundClear = SgcSpawnClearance.Find(survivor.GetPosition(), survivor, rescued);
			if (!foundClear && cmd.x > 0 && cmd.z > 0)
				foundClear = SgcSpawnClearance.Find(ResolvePos(cmd), survivor, rescued);
			if (foundClear)
			{
				survivor.SetPosition(rescued);
				Print("[IsuSurvivor] Recovered obstructed saved spawn " + m_Id + " at " + rescued);
			}
			else
			{
				Print("[IsuSurvivor] Saved survivor " + m_Id + " needs a clear recovery site");
			}
		}
		m_Npc = survivor;
		m_SgcNextWorldSave = GetGame().GetTickTime() + Math.RandomFloat(100.0, 140.0);
		ResetBodyState();
		if (SgcWorldSlot() && cmd.text != "")
			m_NpcName = cmd.text;
		if (SgcWorldSlot() && cmd.faction != "")
			m_Faction = cmd.faction;
		IsuAgentRegistry.Register(survivor, m_NpcName);
		SgcApplySocial(cmd);
		m_CmdStatus = "done";
		m_CmdDetail = "Native survivor entity restored with its saved body and inventory.";
	}

	// Single-attempt dedicated-server probe. Never enabled by the live planner.
	private void SgcTestDeployKit(IsuCommand cmd, bool placeTerritory)
	{
		bool attempted = m_SgcPlacementAttempted;
		if (placeTerritory)
			attempted = m_SgcFlagPlacementAttempted;
		if (!FileExist("$profile:IsuSurvivor/sgc-placement-test.txt") || attempted)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Fence placement probe is disabled or has already been attempted";
			return;
		}
		if (!NpcReadyOnFoot())
			return;

		ItemBase kit = ItemBase.Cast(m_Npc.GetEntityInHands());
		string kind = "FenceKit";
		if (placeTerritory)
			kind = "TerritoryFlagKit";
		eAIActionManager manager = eAIActionManager.Cast(m_Npc.GetActionManager());
		vector position = ResolvePos(cmd);
		if (!kit || kit.GetType() != kind || kit.IsRuined() || !manager || manager.GetRunningAction() || vector.Distance(m_Npc.GetPosition(), position) > 3.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Need the intact kit in hands and a site within 3 m";
			return;
		}
		ExpansionTerritoryModule territories;
		CF_Modules<ExpansionTerritoryModule>.Get(territories);
		if (placeTerritory && (!territories || !territories.SgcCanClaimSite(m_Npc, position) || SgcFlagNear(position)))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "The AI territory site is not eligible for a new flag";
			return;
		}
		if (!placeTerritory && SgcFenceNear(position))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "A fence blocks the test site";
			return;
		}

		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);
		foreach (Man player : players)
		{
			if (player.GetIdentity() && vector.Distance(player.GetPosition(), position) < 6.0)
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "A player is too close to the test site";
				return;
			}
		}

		ActionBase action = ActionManagerBase.GetAction(ActionDeployObject);
		if (!action)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Native deploy action is unavailable";
			return;
		}

		SgcFencePlacementParams request = new SgcFencePlacementParams();
		request.Position = position;
		request.Orientation = m_Npc.GetOrientation();
		ActionTarget target = new ActionTarget(null, null, -1, position, -1.0);
		if (!ActionDeployObject.Expansion_CheckDeploy(m_Npc, target, kit))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Expansion denied kit deployment under its territory or safe-zone settings";
			return;
		}
		if (placeTerritory)
			m_SgcFlagPlacementAttempted = true;
		else
			m_SgcPlacementAttempted = true;
		m_SgcPlacingTerritory = placeTerritory;
		m_SgcPlacementPosition = position;
		m_SgcPlacementKit = kit;
		m_CmdStartTime = GetGame().GetTickTime();
		m_CmdStatus = "running";
		manager.PerformActionStart(action, target, kit, request);
	}

	private bool SgcFenceNear(vector position)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(position, 2.0, objects, cargos);
		foreach (Object object : objects)
		{
			if (Fence.Cast(object))
				return true;
		}
		return false;
	}

	private TerritoryFlag SgcFlagNear(vector position)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(position, 2.0, objects, cargos);
		foreach (Object object : objects)
		{
			TerritoryFlag flag = TerritoryFlag.Cast(object);
			if (flag)
				return flag;
		}
		return null;
	}

	private void SgcUpdateFencePlacement()
	{
		if (!m_SgcPlacementKit && m_SgcPlacingTerritory)
		{
			TerritoryFlag flag = SgcFlagNear(m_SgcPlacementPosition);
			if (flag)
			{
				ExpansionTerritoryModule territories;
				CF_Modules<ExpansionTerritoryModule>.Get(territories);
				if (territories && territories.SgcRegisterFlag(m_Npc, flag))
				{
					m_CmdStatus = "done";
					m_CmdDetail = "AI territory registered from the consumed kit";
				}
				else
				{
					m_CmdStatus = "failed";
					m_CmdDetail = "Flag placed, but territory registration denied";
				}
				return;
			}
		}
		if (!m_SgcPlacementKit && !m_SgcPlacingTerritory && SgcFenceNear(m_SgcPlacementPosition))
		{
			m_CmdStatus = "done";
			m_CmdDetail = "Fence appeared at the site and the original kit was consumed";
		}
		else if (GetGame().GetTickTime() - m_CmdStartTime > 20)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Placement outcome unconfirmed. Inspect kit and site before retrying.";
		}
	}

	// Gegenstand auf den Boden legen (native eAI-Drop-Routine mit Animation).
	// text = Classname; leer = Item in der Hand.
	private void CmdDrop(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		if (cmd.text == "")
		{
			if (m_Npc.eAI_DropItemInHands(true))
			{
				m_CmdStatus = "done";
				m_CmdDetail = "Item aus der Hand abgelegt";
			}
			else
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "nichts in der Hand";
			}
			return;
		}

		ItemBase wanted = null;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		foreach (EntityAI ent : items)
		{
			ItemBase item = ItemBase.Cast(ent);
			if (item && item.GetType() == cmd.text)
			{
				wanted = item;
				break;
			}
		}

		if (!wanted)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "nicht im Inventar: " + cmd.text;
			return;
		}

		// Steckt das Item in einer Waffe (Magazin/Optik)? Dann verlaesst es das
		// Inventar nie - frueher meldete drop trotzdem "done" ("Mag klebt im
		// Inventar"). Klar abweisen statt zu luegen.
		if (Weapon_Base.Cast(wanted.GetHierarchyParent()))
		{
			m_CmdStatus = "failed";
			m_CmdDetail = cmd.text + " steckt in einer Waffe - erst entladen/abbauen";
			return;
		}

		// Stueckzahl VOR dem Drop: Hand-Items legt Expansion als KLON ab
		// (Expansion_CloneItemToLocation), das Original haengt bis Frame-Ende
		// noch am NPC - die Erfolgspruefung zaehlt darum per Classname.
		int countBefore = CountItemType(cmd.text);

		if (m_Npc.eAI_DropItem(wanted, true))
		{
			// Verifizieren: liegt das Item noch im NPC, war der Drop nur
			// scheinbar erfolgreich
			if (wanted && wanted.GetHierarchyRootPlayer() == m_Npc)
			{
				// Reservierung loesen (z.B. Izh43 nach haengender Waffen-Action)
				// und direkt synchron erneut droppen - die Action-Variante oben
				// bleibt sonst stecken.
				InventoryLocation il_w = new InventoryLocation();
				if (wanted.GetInventory().GetCurrentInventoryLocation(il_w))
					m_Npc.GetHumanInventory().ClearInventoryReservationEx(wanted, il_w);
				m_Npc.eAI_DropItemImpl(wanted);
			}
			if (wanted && wanted.GetHierarchyRootPlayer() == m_Npc)
			{
				// NICHT sofort "failed": der Drop laeuft oft erst im naechsten
				// Frame durch (asynchrone Action bzw. Klon). Frueher meldete
				// drop "haengt fest", obwohl das Item 17 ms spaeter am Boden lag
				// (Viktor Izh18, Birgit Derringer 24.10.) - ohne Ablage-Marke
				// sammelte loot_area es wieder ein. UpdateDropRetry prueft bis
				// zu 3 Ticks (Muster UpdateEquipRetry).
				m_DropPendingItem = wanted;
				m_DropPendingType = cmd.text;
				m_DropPendingCount = countBefore;
				m_DropPendingTries = 0;
				m_CmdStatus = "running";
				m_CmdDetail = cmd.text + " wird abgelegt...";
				return;
			}
			// Bot-Drops bekommen sonst nur 300 s Lifetime und despawnen mitten
			// in der Uebergabe - auf 4 h anheben, damit Depots/Uebergaben halten.
			// Ist der Zeiger weg (Hand-Item als Klon abgelegt), den Klon am
			// Boden per exaktem Classname suchen.
			if (wanted)
			{
				wanted.SetLifetime(14400);
			}
			else
			{
				ItemBase dropClone = FindNearestGroundItem(cmd.text, 3.0);
				if (dropClone && dropClone.GetType() == cmd.text)
					dropClone.SetLifetime(14400);
			}
			m_CmdStatus = "done";
			m_CmdDetail = cmd.text + " abgelegt";
		}
		else
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "eAI_DropItem fehlgeschlagen: " + cmd.text;
		}
	}

	// drop: Ablage ueber bis zu 3 Ticks verifizieren. Erfolg = weniger Stueck
	// dieses Classnames im Inventar als vorher ODER das Original haengt nicht
	// mehr am NPC. Dann SetLifetime auf das Bodenobjekt (bei einem Klon per
	// Classname in 3 m gesucht). Nach 3 Ticks ohne Wirkung -> failed mit dem
	// bisherigen Text (dayz_mcp prueft "haengt im Inventar fest").
	private void UpdateDropRetry()
	{
		if (!m_Npc || !m_Npc.IsAlive())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "npc gestorben";
			m_DropPendingItem = null;
			m_DropPendingType = "";
			return;
		}

		bool dropOk = false;
		if (CountItemType(m_DropPendingType) < m_DropPendingCount)
			dropOk = true;
		if (!dropOk && m_DropPendingItem && m_DropPendingItem.GetHierarchyRootPlayer() != m_Npc)
			dropOk = true;

		if (dropOk)
		{
			ItemBase dropGround = null;
			if (m_DropPendingItem && !m_DropPendingItem.GetHierarchyParent())
				dropGround = m_DropPendingItem;
			if (!dropGround)
				dropGround = FindNearestGroundItem(m_DropPendingType, 3.0);
			// nur den exakten Classname (FindNearestGroundItem faellt sonst auf
			// Teilstring-Treffer zurueck, z.B. Izh18 -> Izh18Shotgun)
			if (dropGround && dropGround.GetType() != m_DropPendingType)
				dropGround = null;
			if (dropGround)
				dropGround.SetLifetime(14400);
			m_CmdStatus = "done";
			m_CmdDetail = m_DropPendingType + " abgelegt";
			m_DropPendingItem = null;
			m_DropPendingType = "";
			return;
		}

		m_DropPendingTries++;
		if (m_DropPendingTries >= 3)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = m_DropPendingType + " haengt im Inventar fest (Reservierung)";
			m_DropPendingItem = null;
			m_DropPendingType = "";
		}
	}

	// Befreiung aus festgefahrenen Zustaenden: liegend verkeilt, haengende
	// Action, vergessenes Halt-Flag, Geometrie-Klemmer.
	private void PerformUnstick()
	{
		m_Npc.DisableSimulation(false);
		m_Npc.eAI_SetHalt(false);

		ActionManagerBase am = m_Npc.GetActionManager();
		if (am)
			am.Interrupt();

		m_Npc.Expansion_GetUp();

		// Ordinary movement recovery keeps the survivor on its current floor.
		vector pos = m_Npc.GetPosition();
		vector recovered;
		if (SgcBelowGround(pos) && SgcSpawnClearance.Find(pos, m_Npc, recovered))
			m_Npc.SetPosition(recovered);
	}

	private void CmdUnstick()
	{
		if (!m_Npc)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein npc vorhanden";
			return;
		}

		PerformUnstick();
		EnsureOwnGroup();

		eAIGroup group = m_Npc.GetGroup();
		if (group)
		{
			group.ClearWaypoints();
			group.AddWaypoint(m_Npc.GetPosition());
			group.SetWaypointBehaviour(eAIWaypointBehavior.HALT);
		}

		m_CmdStatus = "done";
		m_CmdDetail = "aufgerichtet und befreit";
	}

	// Eigene Gruppe sicherstellen (beendet ein laufendes follow). Noetig vor
	// jeder Wegpunkt-Steuerung, sonst wuerden wir die Spielergruppe dirigieren.
	private void EnsureOwnGroup()
	{
		if (!m_Npc)
			return;

		eAIGroup group = m_Npc.GetGroup();
		if (group && group.GetLeader() == m_Npc && !m_Following)
			return;

		eAIGroup own = eAIGroup.CreateGroup(CreateFactionByName(m_Faction));
		m_Npc.SetGroup(own);
		own.SetWaypointBehaviour(eAIWaypointBehavior.HALT);
		m_Following = false;
	}

	// ----------------------------------------------------------- Dev-Helfer

	private void CmdTeleportPlayer(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		array<Man> players = new array<Man>();
		GetGame().GetPlayers(players);

		PlayerBase target = null;
		foreach (Man man : players)
		{
			PlayerBase pb = PlayerBase.Cast(man);
			if (!pb || !pb.GetIdentity())
				continue;
			if (cmd.text != "" && pb.GetIdentity().GetName() != cmd.text)
				continue;
			target = pb;
			break;
		}

		if (!target)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein verbundener Spieler gefunden (filter: " + cmd.text + ")";
			return;
		}

		vector pos = m_Npc.GetPosition() + "2 0 2";
		pos[1] = GetGame().SurfaceY(pos[0], pos[2]);
		target.SetPosition(pos);

		m_CmdStatus = "done";
		m_CmdDetail = target.GetIdentity().GetName() + " -> npc";
	}

	private void CmdSpawnItem(IsuCommand cmd)
	{
		if (cmd.text == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "spawn_item braucht text=Classname";
			return;
		}

		vector pos;
		if (cmd.x != 0 || cmd.z != 0)
		{
			pos = ResolvePos(cmd);
		}
		else
		{
			if (!NpcReady())
				return;
			pos = m_Npc.GetPosition() + m_Npc.GetDirection() * 1.5;
		}

		Object obj = GetGame().CreateObjectEx(cmd.text, pos, ECE_PLACE_ON_SURFACE);
		if (!obj)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "CreateObjectEx fehlgeschlagen: " + cmd.text;
			return;
		}

		m_CmdStatus = "done";
		m_CmdDetail = cmd.text;
	}

	private void CmdSpawnInfected(IsuCommand cmd)
	{
		string classname = cmd.text;
		if (classname == "")
			classname = "ZmbM_HermitSkinny_Beige";

		vector center;
		int count = 1;
		bool scatter = false;
		if (cmd.x != 0 || cmd.z != 0)
		{
			// Mit Koordinaten (Missionen/Horde): count 1..10 hart gekappt,
			// kleine Streuung 5-10 m, damit die Horde nicht auf einem Punkt stapelt.
			center = ResolvePos(cmd);
			scatter = true;
			count = Math.Round(cmd.count);
			if (count < 1)
				count = 1;
			if (count > 10)
				count = 10;
		}
		else
		{
			// Ohne Koordinaten: altes Verhalten - 25 m voraus, genau 1 Stueck.
			if (!NpcReady())
				return;
			center = m_Npc.GetPosition() + m_Npc.GetDirection() * 25.0;
			center[1] = GetGame().SurfaceY(center[0], center[2]);
		}

		int spawned = 0;
		for (int i = 0; i < count; i++)
		{
			vector pos = center;
			if (scatter)
			{
				float ang = Math.RandomFloatInclusive(0, Math.PI2);
				float rad = Math.RandomFloatInclusive(5.0, 10.0);
				pos[0] = pos[0] + Math.Sin(ang) * rad;
				pos[2] = pos[2] + Math.Cos(ang) * rad;
				pos[1] = GetGame().SurfaceY(pos[0], pos[2]);
			}

			// initAI = true, sonst steht der Infizierte hirnlos herum
			Object obj = GetGame().CreateObject(classname, pos, false, true);
			if (obj)
				spawned++;
		}

		if (spawned == 0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "CreateObject fehlgeschlagen: " + classname;
			return;
		}

		m_CmdStatus = "done";
		if (spawned == 1)
			m_CmdDetail = classname;
		else
			m_CmdDetail = classname + " x" + spawned.ToString();
	}

	// ------------------------------------------------------ Welt & Medizin

	// Naechstes offenes Wasser (Teich/Meer) per radialem Sampling finden:
	// 8 Richtungen, 25-m-Schritte bis max_dist (Default 300). Geliefert wird
	// der LETZTE Landpunkt VOR dem Wassertreffer - der NPC soll am Ufer
	// stehen, nicht schwimmen. detail bei Erfolg: "x z pond|sea".
	private void CmdFindWater(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		float maxDist = cmd.max_dist;
		if (maxDist <= 0)
			maxDist = 300.0;

		vector origin = m_Npc.GetPosition();
		float bestDist = maxDist + 1.0;
		vector bestPoint = origin;
		string bestKind = "";

		for (int dir = 0; dir < 8; dir++)
		{
			float angle = dir * (Math.PI2 / 8.0);
			float dx = Math.Sin(angle);
			float dz = Math.Cos(angle);
			vector lastLand = origin;

			for (float step = 25.0; step <= maxDist; step = step + 25.0)
			{
				float sx = origin[0] + dx * step;
				float sz = origin[2] + dz * step;

				string kind = "";
				if (GetGame().SurfaceIsPond(sx, sz))
					kind = "pond";
				else if (GetGame().SurfaceIsSea(sx, sz))
					kind = "sea";

				if (kind == "")
				{
					// noch Land: Punkt als potenziellen Ufer-Standort merken
					lastLand = Vector(sx, GetGame().SurfaceY(sx, sz), sz);
					continue;
				}

				if (step < bestDist)
				{
					bestDist = step;
					bestPoint = lastLand;
					bestKind = kind;
				}
				break;   // erster Wassertreffer beendet diese Richtung
			}
		}

		if (bestKind == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein Wasser in " + maxDist.ToString() + " m gefunden";
			return;
		}

		float bx = bestPoint[0];
		float bz = bestPoint[2];
		m_CmdStatus = "done";
		m_CmdDetail = bx.ToString() + " " + bz.ToString() + " " + bestKind;
	}

	// Einen Kameraden (Agent oder Spieler) in 3 m medizinisch versorgen.
	// cmd.target = Name, cmd.item = Classname aus dem EIGENEN Inventar.
	// Server-authoritativ, Mechanik wie die Vanilla-Target-Aktionen
	// (actionbandagebase.c / actionsplinttarget.c), nur ohne Animation.
	private void CmdTreatOther(IsuCommand cmd)
	{
		if (!NpcReady())
			return;

		if (cmd.target == "" || cmd.item == "")
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "treat_other braucht target=Name und item=Classname";
			return;
		}

		// Patient per Name: erst Agenten-Kamerad (Registry), dann menschlicher
		// Spieler (Identity-Name) - gleiche Reihenfolge wie hand_over/follow.
		PlayerBase patient = IsuAgentRegistry.FindByName(cmd.target);
		if (!patient)
		{
			array<Man> players = new array<Man>();
			GetGame().GetPlayers(players);
			foreach (Man man : players)
			{
				PlayerBase pb = PlayerBase.Cast(man);
				if (!pb || !pb.GetIdentity() || !pb.IsAlive())
					continue;
				if (pb.GetIdentity().GetName() != cmd.target)
					continue;
				patient = pb;
				break;
			}
		}

		if (!patient)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein lebender Spieler/Survivor namens '" + cmd.target + "'";
			return;
		}

		if (vector.Distance(m_Npc.GetPosition(), patient.GetPosition()) > 3.0)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = cmd.target + " ist zu weit weg (max 3 m zum Behandeln)";
			return;
		}

		// Medizin-Item aus dem EIGENEN Inventar (wird verbraucht)
		ItemBase med = null;
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			ItemBase it = ItemBase.Cast(ent);
			if (it && it.GetType() == cmd.item)
			{
				med = it;
				break;
			}
		}

		if (!med)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "nicht im Inventar: " + cmd.item;
			return;
		}

		string medType = med.GetType();

		if (medType == "BandageDressing" || medType == "Rag")
		{
			if (!patient.IsBleeding())
			{
				m_CmdStatus = "failed";
				m_CmdDetail = cmd.target + " blutet nicht";
				return;
			}
			// Wie Vanilla ApplyBandage (gemeinsamer Pfad mit dem Blutungs-Reflex).
			ApplyDressing(patient, med);
			m_CmdStatus = "done";
			m_CmdDetail = cmd.target + " verbunden (" + medType + ")";
			return;
		}

		if (medType == "Splint")
		{
			if (patient.GetBrokenLegs() != eBrokenLegs.BROKEN_LEGS)
			{
				m_CmdStatus = "failed";
				m_CmdDetail = cmd.target + " hat keinen unversorgten Beinbruch";
				return;
			}
			// Wie Vanilla ActionSplintTarget: Beine teilheilen, Schiene anlegen.
			patient.ApplySplint();
			patient.GetInventory().CreateInInventory("Splint_Applied");
			patient.SetBrokenLegs(eBrokenLegs.BROKEN_LEGS_SPLINT);
			med.Delete();
			m_CmdStatus = "done";
			m_CmdDetail = cmd.target + " geschient";
			return;
		}

		if (medType == "SalineBagIV" || medType == "BloodBagIV")
		{
			// Vereinfachte Infusion: +500 Blut sofort (Vanilla regeneriert ueber
			// den Saline-Modifier bzw. transferiert ueber Zeit). Blutgruppen-Check
			// BEWUSST weggelassen - haemolytisches Roulette waere fuer die
			// Agenten nur Frust ohne Erkenntnisgewinn.
			patient.AddHealth("GlobalHealth", "Blood", 500);
			med.Delete();
			m_CmdStatus = "done";
			m_CmdDetail = cmd.target + " infundiert (+500 Blut, " + medType + ")";
			return;
		}

		m_CmdStatus = "failed";
		m_CmdDetail = "unbekanntes Behandlungs-Item: " + medType + " (BandageDressing/Rag/Splint/SalineBagIV/BloodBagIV)";
	}

	// ------------------------------------------------------ Befehls-Updates

	private void UpdateRunningCommand()
	{
		if (m_CmdStatus != "running")
			return;
		if (m_CmdAction == "sgc_unpack_resource_box")
		{
			SgcUpdateResourceBox();
			return;
		}
		if (m_CmdAction == "sgc_harvest_local_logs" || m_CmdAction == "sgc_salvage_local_planks")
		{
			SgcUpdateHarvestTimber();
			return;
		}

#ifdef BS_BaseBuilding
		if (m_CmdAction == "sgc_draw_bs_blueprint")
		{
			SgcUpdateBsBlueprint();
			return;
		}
#endif

		if (m_CmdAction == "build_fence_frame")
		{
			SgcUpdateFenceBuild();
			return;
		}

		if (m_CmdAction == "sgc_test_deploy_fence_kit" || m_CmdAction == "sgc_test_claim_territory")
		{
			SgcUpdateFencePlacement();
			return;
		}

		// Pending-Items ZUERST: der fetch-Pfad wechselt nach dem Aufheben in
		// die Anzieh-Phase (CmdWear setzt m_WearPendingItem), m_CmdAction
		// bleibt aber "fetch" - der Action-String-Dispatch liesse den Retry
		// sonst nie laufen (Kommando haengt ewig in "running", Item-Claim
		// blockiert die anderen Bots).
		if (m_WearPendingItem)
			UpdateWearRetry();
		else if (m_EquipPendingItem)
			UpdateEquipRetry();
		else if (m_CmdAction == "move_to" || m_CmdAction == "flee" || IsPickupAction() || m_CmdAction == "loot_corpse" || m_CmdAction == "loot_container" || m_CmdAction == "store_container" || m_CmdAction == "harvest" || m_CmdAction == "regroup")
			UpdateWalk();
		else if (m_CmdAction == "engage")
			UpdateEngage();
		else if (m_CmdAction == "hunt")
			UpdateHunt();
		else if (m_CmdAction == "wear")
			UpdateWearRetry();
		else if (m_CmdAction == "equip_best" || m_CmdAction == "equip")
			UpdateEquipRetry();
		else if (m_CmdAction == "drop")
			UpdateDropRetry();
	}

	// equip_best: eAI_TakeItemToHands scheitert oft nur, weil die Hand nach
	// EnsureHandsFree erst im naechsten Frame frei wird - hier (1 Hz) den
	// Waffe-in-die-Hand-Versuch wiederholen, statt sofort aufzugeben.
	private void UpdateEquipRetry()
	{
		// Zeiger weg heisst NICHT Waffe weg: Expansions eAI_TakeItemToHandsImpl
		// KLONT das Item in die Hand (Expansion_CloneItemToLocation) und
		// löscht das Original per ObjectDelete - der EnforceScript-Zeiger
		// wird null, während der Klon längst in der Hand liegt. Genau das
		// meldete equip/equip_best als "Equip-Ziel verschwunden" (Igor/Konrad
		// 08.09.; observe zeigte die Waffe danach in der Hand). Darum über
		// den Classname neu auflösen: Klon in der Hand = done, Klon im
		// Inventar = Retry läuft weiter, sonst ist er wirklich weg.
		if (!m_EquipPendingItem && !ReacquireEquipTarget())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Equip-Ziel verschwunden: " + m_EquipPendingType + " weder in der Hand noch im Inventar";
			AppendHandDropNote();
			m_EquipPendingType = "";
			return;
		}
		if (m_CmdStatus != "running")
			return;   // ReacquireEquipTarget hat den Klon in der Hand gefunden (done)
		// Erst NACH dem Start eingestiegen (Expansion-Gruppenfolge setzt
		// Mitfahrer aufs Fahrzeug des Leaders): sofort klar abbrechen statt 16
		// Ticks bis "Hand blockiert?" (Birgit 24.10. auf dem Motorrad-Sozius)
		if (m_Npc && m_Npc.IsInTransport())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "du sitzt in einem Fahrzeug - Waffe ziehen erst nach vehicle_exit";
			AppendHandDropNote();
			m_EquipPendingItem = null;
			m_EquipPendingType = "";
			return;
		}
		// NPC nur KURZ nicht bereit (frisch gespawnt/animiert direkt nach loot):
		// NICHT faelschlich als "verschwunden" abbrechen, sondern ein paar Ticks
		// warten - genau das liess Konrads vorhandene CZ527 (Logs 20:28) als
		// "Equip-Ziel verschwunden" scheitern, obwohl die Waffe im Inventar lag.
		if (!NpcReady())
		{
			m_EquipPendingTries++;
			if (m_EquipPendingTries >= 12)
			{
				m_CmdStatus = "failed";
				m_CmdDetail = "NPC wurde nicht rechtzeitig bereit fuers Waffe-Ziehen";
				AppendHandDropNote();
				m_EquipPendingItem = null;
			}
			return;
		}

		// ENTSCHEIDEND: verifizieren, dass die Waffe WIRKLICH in der Hand liegt -
		// nicht nur, dass eAI_TakeItemToHands die Aktion angenommen hat. Erst dann
		// "done", sonst meldet equip_best Erfolg mit dem Holzstab in der Hand.
		ItemBase inHands = ItemBase.Cast(m_Npc.GetHumanInventory().GetEntityInHands());
		if (inHands && (inHands == m_EquipPendingItem || inHands.GetType() == m_EquipPendingType))
		{
			SlingSecondaryWeapons(inHands);
			m_CmdStatus = "done";
			m_CmdDetail = inHands.GetType();
			AppendHandDropNote();
			m_EquipPendingItem = null;
			m_EquipPendingType = "";
			return;
		}

		m_EquipPendingTries++;
		// Noch nicht in der Hand: das Ziehen nur ALLE PAAR Ticks neu anstossen
		// (nicht jeden), damit eine laufende Zieh-Aktion abschliessen kann statt
		// staendig neu zu starten - genau das liess Konrads CZ527 nie in die Hand.
		if (m_EquipPendingTries % 3 == 0)
		{
			if (!EnsureHandsFree(m_EquipPendingItem))
			{
				m_CmdStatus = "failed";
				m_CmdDetail = HandsBlockedDetail();
				AppendHandDropNote();
				m_EquipPendingItem = null;
				m_EquipPendingType = "";
				return;
			}
			m_Npc.eAI_TakeItemToHands(m_EquipPendingItem, true);
		}

		// Schwelle 16 (war 8): die Nicht-bereit-Warteticks oben zaehlen denselben
		// Zaehler hoch, also mehr Budget lassen - bleibt unter dem 30s-Python-Timeout.
		if (m_EquipPendingTries >= 16)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Waffe liess sich nicht in die Hand nehmen (Hand blockiert?): " + m_EquipPendingItem.GetType();
			AppendHandDropNote();
			m_EquipPendingItem = null;
		}
	}

	// Equip-Ziel über den Classname neu finden (Klon nach Take-to-Hands).
	// true = weitermachen (Item wieder referenziert ODER Klon liegt schon in
	// der Hand, dann ist das Kommando hier abgeschlossen), false = wirklich weg.
	private bool ReacquireEquipTarget()
	{
		if (!m_Npc || m_EquipPendingType == "")
			return false;
		ItemBase inHands = ItemBase.Cast(m_Npc.GetHumanInventory().GetEntityInHands());
		if (inHands && inHands.GetType() == m_EquipPendingType)
		{
			SlingSecondaryWeapons(inHands);
			m_CmdStatus = "done";
			m_CmdDetail = m_EquipPendingType;
			AppendHandDropNote();
			m_EquipPendingItem = null;
			m_EquipPendingType = "";
			return true;
		}
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		foreach (EntityAI ent : items)
		{
			ItemBase it = ItemBase.Cast(ent);
			if (!it || it.IsRuined())
				continue;
			if (it.GetType() == m_EquipPendingType)
			{
				m_EquipPendingItem = it;
				return true;
			}
		}
		return false;
	}

	// wear: nach dem Ausziehen wird der Körper-Slot oft erst im nächsten
	// Frame frei - hier (1 Hz) den Anzieh-Versuch wiederholen
	private void UpdateWearRetry()
	{
		if (!m_WearPendingItem)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "wear-Item verschwunden";
			return;
		}

		if (TakeToBodySlot(m_WearPendingItem))
		{
			m_CmdStatus = "done";
			m_CmdDetail = m_WearPendingItem.GetType() + " angezogen (Slot getauscht)" + WearLeftoverNote(null, 0);
			m_WearPendingItem = null;
			return;
		}

		m_WearPendingTries++;
		if (m_WearPendingTries >= 5)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Slot wurde nicht frei fuer " + m_WearPendingItem.GetType() + " (" + m_WearDiag.Trim() + ")";
			m_WearPendingItem = null;
		}
	}

	private void UpdateEngage()
	{
		if (!m_Npc || !m_Npc.IsAlive())
		{
			ReleaseMeleeLock();
			m_CmdStatus = "failed";
			m_CmdDetail = "npc gestorben";
			m_EngageTarget = null;
			return;
		}

		// Nahkampf-Eskalation MUSS vor dem Fighting-FSM-Return stehen, sonst
		// liefe sie waehrend des Kampfes nie. Schwellen bewusst konservativ:
		// angeschlagen (HP < 50 %) oder 3+ akute Gegner -> Expansion darf zur
		// Schusswaffe greifen. m_eAI_AcuteDangerTargetCount zaehlt Infizierte/
		// Kreaturen in akuter Naehe (eAIBase.c:87, gepflegt in 1990-2002),
		// GetHealth01("", "") wie Expansions eigenes preferMelee-Kriterium
		// (object.c:997, eaistate_takeitemtohands.c:120).
		if (m_EngageMelee && m_Npc.GetHealth01("", "") < 0.5)
			EscalateEngage("HP unter 50 %");
		if (m_EngageMelee && m_Npc.m_eAI_AcuteDangerTargetCount >= 3)
			EscalateEngage("3+ Gegner nah");

		if (!m_EngageTarget || !m_EngageTarget.IsAlive())
		{
			// "Ziel eliminiert" heisst nur: das Ziel lebt nicht mehr - wer es
			// getoetet hat, prueft der Mod nicht (Spieler/Kameraden schiessen mit).
			// SCHUSS/HAND/ESK verraten, ob DIESER NPC geschossen hat.
			m_CmdStatus = "done";
			m_CmdDetail = EngageResultDetail("Ziel eliminiert");
			m_EngageTarget = null;
			ReleaseMeleeLock();
			return;
		}

		// Timeout ueber die eigene Startzeit (nicht m_CmdStartTime, das jedes
		// Nachziehen per StartWalk zuruecksetzt); 175 s, knapp unter dem
		// Python-Timeout von 180 s, damit der Mod das Ergebnis zuerst meldet.
		float now = GetGame().GetTickTime();
		if (now - m_EngageStartTime > 175)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = EngageResultDetail("Ziel lebt nach 175s noch");
			m_EngageTarget = null;
			ReleaseMeleeLock();
			return;
		}

		// Waehrend die Kampf-FSM aktiv ist, nicht in die Bewegung pfuschen
		if (m_Npc.m_eAI_IsFightingFSM)
			return;

		// Ziel bewegt sich: Wegpunkt nachziehen, sobald er > 5 m daneben liegt
		vector targetPos = m_EngageTarget.GetPosition();
		if (Dist2D(m_MoveTarget, targetPos) > 5.0)
			StartWalk(targetPos);
	}

	private void UpdateWalk()
	{
		if (!m_Npc || !m_Npc.IsAlive())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "npc gestorben oder verschwunden";
			ReleaseClaim();   // sonst bleibt das geclaimte Item fuer alle gesperrt
			return;
		}

		IsuBridge deliveryPeer;
		if (m_CmdAction == "move_to" && m_SgcHandoffTargetSlot != "")
		{
			deliveryPeer = SgcAvailableClanPeer(m_SgcHandoffTargetSlot, 18.0);
			if (!deliveryPeer || m_Npc.IsInTransport() || m_Npc.IsBleeding() || deliveryPeer.m_Npc.IsBleeding() || GetGame().GetTickTime() >= m_SgcHandoffDeadline)
			{
				StopSgcHandoffApproach();
				return;
			}
			if (vector.Distance(m_MoveTarget, deliveryPeer.m_Npc.GetPosition()) > 1.75)
			{
				StopSgcHandoffApproach();
				return;
			}
		}

		// Pickup-Ziel kann zwischenzeitlich verschwinden: jedes eAI-Aufheben
		// ist Clone+Delete, was unsere Referenz nullt, obwohl ein gleiches
		// Item oft weiter daliegt. EINMAL neu suchen, bevor wir aufgeben.
		// Gilt auch fuer "fetch" (Radial "Hol das" = Pickup + Anziehen).
		if (IsPickupAction() && GetGame().GetTickTime() >= m_PickupDeadline)
		{
			CmdStop();
			m_PickupItem = null;
			m_PickupWalking = false;
			ReleaseClaim();
			m_CmdStatus = "failed";
			m_CmdDetail = "Pickup timed out after 60 seconds";
			return;
		}
		if (IsPickupAction() && !m_PickupItem)
		{
			ItemBase again = FindNearestGroundItem(m_PickupFilter, 50.0);
			if (again)
			{
				m_PickupItem = again;
				ClaimItem(again);
				StartWalk(again.GetPosition());
				return;
			}
			m_CmdStatus = "failed";
			m_CmdDetail = "Item verschwunden (evtl. von jemandem aufgehoben)";
			return;
		}

		// regroup: Ziel nachfuehren (Spieler im Fahrzeug / laufender Kamerad).
		// Frueher lief der NPC 4 min zu einem eingefrorenen Punkt ("Laeuft noch
		// 672 m", Birgit 24.10.). Alle 5 s neu setzen, wenn das Ziel > 10 m vom
		// Wegpunkt weg ist. StartWalk setzt m_CmdStartTime/m_LastProgressTime
		// zurueck - darum ein eigener 300-s-Deckel ueber m_RegroupStart.
		// Den Fortschritts-Zeitstempel ueber das Nachfuehren hinweg erhalten:
		// sonst setzt jedes Retarget (alle 5 s bei bewegtem Ziel) die 20-s-
		// Selbstheilung und den 45-s-Abbruch zurueck, und ein an Geometrie
		// haengender NPC rennt bis zum 300-s-Deckel gegen die Wand. m_BestDist
		// misst danach gegen den neuen Wegpunkt; m_TriedUnstick bleibt unberuehrt.
		// Eigene Variable rnow, 'now' wird unten in derselben Funktion deklariert.
		if (m_CmdAction == "regroup" && m_RegroupTarget)
		{
			float rnow = GetGame().GetTickTime();
			if (rnow - m_RegroupStart > 300)
			{
				int regroupLeft = Math.Round(Dist2D(m_Npc.GetPosition(), m_RegroupTarget.GetPosition()));
				m_CmdStatus = "failed";
				m_CmdDetail = m_RegroupTargetName + " nach 300s nicht erreicht (Distanz " + regroupLeft.ToString() + " m)";
				m_RegroupTarget = null;
				RestoreSpeed();
				return;
			}
			if (rnow - m_LastRegroupRetarget > 5.0 && Dist2D(m_RegroupTarget.GetPosition(), m_MoveTarget) > 10.0)
			{
				float rKeepProgress = m_LastProgressTime;
				m_LastRegroupRetarget = rnow;
				StartWalk(m_RegroupTarget.GetPosition());
				m_LastProgressTime = rKeepProgress;
				return;
			}
		}

		float now = GetGame().GetTickTime();
		float dist = Dist2D(m_Npc.GetPosition(), m_MoveTarget);
#ifdef BS_BaseBuilding
		// A deck receipt requires physical support. Skip generic stuck recovery here.
		if (m_SgcFloorWalk)
		{
			SgcCheckFloorWalk(now, dist);
			return;
		}
#endif

		// pickup/fetch: Ankunft bei 1,4 m (2D), damit die anschliessende 3D-
		// Reichweitenpruefung (2 m, DoTakePickupItem) Hang/Tisch noch schafft;
		// bei 2,0 m 2D scheiterte der Griff knapp ("ausser Reichweite").
		float arriveDist = 3.0;
		if (IsPickupAction())
			arriveDist = 1.4;
		else if (m_CmdAction == "move_to" && m_SgcPreciseMove)
			arriveDist = 0.8;

		if (dist < arriveDist)
		{
			if (deliveryPeer)
			{
				if (vector.Distance(m_Npc.GetPosition(), deliveryPeer.m_Npc.GetPosition()) > 2.0)
				{
					StopSgcHandoffApproach();
					return;
				}
				m_SgcHandoffTargetSlot = "";
			}
			OnWalkArrived();
			return;
		}

		if (dist < m_BestDist - 0.5)
		{
			m_BestDist = dist;
			m_LastProgressTime = now;
		}

		// Selbstheilung: nach 20 s ohne Fortschritt EINMAL aufrichten/befreien
		// und den Wegpunkt neu setzen, bevor wir nach 45 s aufgeben
		if (now - m_LastProgressTime > 20 && !m_TriedUnstick)
		{
			m_TriedUnstick = true;
			Print("[IsuSurvivor] auto-unstick (kein Fortschritt, dist=" + dist.ToString() + ")");
			PerformUnstick();
			StartWalk(m_MoveTarget);
			return;
		}

		if (now - m_LastProgressTime > 45)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "45s ohne Fortschritt, dist=" + dist.ToString();
			RestoreSpeed();
			return;
		}

		if (now - m_CmdStartTime > 600)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "Timeout nach 600s";
			RestoreSpeed();
		}
	}

	private bool IsPickupAction()
	{
		return m_CmdAction == "pickup" || m_CmdAction == "fetch" || m_CmdAction == "sgc_pickup_firearm" || m_CmdAction == "sgc_pickup_ammunition" || m_CmdAction == "sgc_attach_weapon_item";
	}

	private void OnWalkArrived()
	{
		RestoreSpeed();

		if (IsPickupAction())
		{
			DoTakePickupItem();
			return;
		}

		if (m_CmdAction == "loot_corpse" || m_CmdAction == "loot_container")
		{
			DoLootContainer();
			return;
		}

		if (m_CmdAction == "store_container")
		{
			DoStore();
			return;
		}

		if (m_CmdAction == "harvest")
		{
			DoHarvest();
			return;
		}

		// regroup: klare Ankunftsmeldung statt "auf dem Weg zu ..." im done-Text
		if (m_CmdAction == "regroup" && m_RegroupTargetName != "")
		{
			m_CmdDetail = "bei " + m_RegroupTargetName + " angekommen";
			m_RegroupTarget = null;
		}

		m_CmdStatus = "done";
	}

	private void RestoreSpeed()
	{
		if (m_Npc && m_CmdAction == "flee")
			m_Npc.SetMovementSpeedLimits(2.0, 3.0);
	}

	// ----------------------------------------------------------------- State

	private void WriteState()
	{
		m_Seq++;

		IsuState state = new IsuState();
		state.seq = m_Seq;
		state.uptime = GetGame().GetTickTime();
		state.sgc_session = SgcSession();
		// 0.10.0 (24.10.2026): engage-Detail mit |SCHUSS=|HAND=|ESK=, npc.shots,
		// side_command, Magazine mit echter Patronenzahl
		state.bridge_version = "0.10.0";

		if (m_Npc)
		{
			state.npc.spawned = true;
			state.npc.alive = m_Npc.IsAlive();
			state.npc.classname = m_Npc.GetType();

			vector pos = m_Npc.GetPosition();
			state.npc.pos_x = pos[0];
			state.npc.pos_y = pos[1];
			state.npc.pos_z = pos[2];
			state.npc.heading = m_Npc.GetOrientation()[0];

			state.npc.health = m_Npc.GetHealth("GlobalHealth", "Health");
			state.npc.blood = m_Npc.GetHealth("GlobalHealth", "Blood");
			state.npc.water = m_Npc.GetStatWater().Get();
			state.npc.energy = m_Npc.GetStatEnergy().Get();
			state.npc.heat_comfort = m_Npc.GetStatHeatComfort().Get();
			if (m_Npc.GetStomach())
				state.npc.stomach_volume = m_Npc.GetStomach().GetStomachVolume();
			if (m_Npc.GetStatWet())
				state.npc.wet = m_Npc.GetStatWet().Get();
			// "im Kampf" nur, wenn die Fighting-FSM laeuft UND das Ziel kein
			// Item ist: Expansion nutzt die Fighting-FSM auch zum Ansteuern von
			// Loot (eAI_SetIsFightingFSM behandelt target.IsItem() eigens,
			// eAIBase.c:8702-8712; eAITarget.IsItem eAITarget.c:184). Das rohe
			// Flag meldete direkt nach dem Spawn alle drei NPCs "im KAMPF".
			// TargetCount() vorab (eAIBase.c:1922), weil GetTarget() blind
			// m_eAI_Targets[0] liest (eAIBase.c:1927-1930).
			bool isuFightFlag = false;
			if (m_Npc.m_eAI_IsFightingFSM && m_Npc.TargetCount() > 0)
			{
				eAITarget isuFightTgt = m_Npc.GetTarget();
				if (isuFightTgt && !isuFightTgt.IsItem())
					isuFightFlag = true;
			}
			state.npc.fighting = isuFightFlag;
			state.npc.name = m_NpcName;
			state.npc.sgc_faction = m_Faction;
			state.npc.sgc_team = m_SgcTeam;
			state.npc.following = m_Following;
			state.npc.unconscious = m_Npc.IsUnconscious();
			state.npc.in_vehicle = m_Npc.IsInTransport();
			// Blutung sichtbar machen: ohne das Feld wusste der NPC nie, DASS
			// er blutet (run_agent macht daraus den DU-BLUTEST-Weckruf).
			state.npc.bleeding = m_Npc.IsBleeding();
			state.npc.auto_bandages = m_AutoBandages;
			// Schusszaehler dieses Koerpers (modded Weapon_Base.EEFired in
			// IsuEAIPatches.c) - run_agent macht daraus die Info-Zeile SCHUESSE
			state.npc.shots = IsuAgentRegistry.ShotCount(m_Npc);
			state.npc.last_shot_weapon = IsuAgentRegistry.LastShotWeapon(m_Npc);

			EntityAI inHands = m_Npc.GetHumanInventory().GetEntityInHands();
			if (inHands)
				state.npc.in_hands = inHands.GetType();

			float collectStarted = SgcPerformance.Begin();
			CollectInventory(state);
			SgcPerformance.EndPhase(SgcPerformance.INVENTORY, collectStarted);
			ObserveNearby(state, pos);
			CollectDisease(state);
		}

		CollectWorld(state);

		state.command.id = m_CmdId;
		state.command.action = m_CmdAction;
		state.command.status = m_CmdStatus;
		state.command.detail = m_CmdDetail;
		if (m_SgcBuildReceiptId != "" && m_SgcBuildReceiptId == m_CmdId)
			state.command.materials_used = m_SgcBuildMaterialsUsed;
		state.command.build_pose = m_SgcBuildPose;
		if (m_CmdStatus == "running" && m_Npc)
			state.command.dist_to_target = Dist2D(m_Npc.GetPosition(), m_MoveTarget);

		// Neben-Befehl (C6): bridge.wait_status akzeptiert fuer die eigene
		// cmd_id auch diesen Block
		state.side_command.id = m_SideCmdId;
		state.side_command.action = m_SideCmdAction;
		state.side_command.status = m_SideCmdStatus;
		state.side_command.detail = m_SideCmdDetail;

		state.chat = m_Chat;
		state.errors = m_Errors;

		float writeStarted = SgcPerformance.Begin();
		if (SgcPerformance.MeasureSnapshotWrite())
			WriteMeasuredSnapshot(state);
		else
			JsonFileLoader<IsuState>.JsonSaveFile(m_StateFile, state);
		SgcPerformance.EndPhase(SgcPerformance.SNAPSHOT, writeStarted);
	}

	private void WriteMeasuredSnapshot(IsuState state)
	{
		// Keep the standard loader's serializer format and overwrite behavior.
		float started = SgcPerformance.Begin();
		string contents = JsonFileLoader<IsuState>.JsonMakeData(state);
		started = SgcPerformance.EndPhase(SgcPerformance.SNAPSHOT_JSON, started);
		FileHandle handle = OpenFile(m_StateFile, FileMode.WRITE);
		if (handle != 0)
		{
			FPrint(handle, contents);
			CloseFile(handle);
		}
		SgcPerformance.EndPhase(SgcPerformance.SNAPSHOT_IO, started);
	}

	private void ObserveNearby(IsuState state, vector position)
	{
		int limit = SgcPerformance.NearbyReuseMs();
		bool urgent = !state.npc.alive || state.npc.fighting || state.npc.bleeding || state.npc.unconscious;
		if (SgcSimulationLod.Enabled() && (SgcWorldSlot() || m_Id == "viktor" || m_Id == "birgit" || m_Id == "hanna"))
		{
			if (!m_SgcLodSlot || m_SgcLodBody != m_Npc)
			{
				m_SgcLodSlot = new SgcLodSlot();
				m_SgcLodBody = m_Npc;
			}
			bool criticalVitals = state.npc.water < 1800 || state.npc.energy < 1800 || state.npc.health < 65;
			bool transaction = m_SideCmdStatus == "running" || (m_CmdStatus == "running" && m_CmdAction != "move_to");
			bool protectedWork = urgent || criticalVitals || transaction || state.npc.following || state.npc.in_vehicle;
			limit = SgcSimulationLod.ObservationReuse(m_SgcLodSlot, position, state.uptime, protectedWork, state.npc);
		}
		else if (m_SgcLodSlot)
		{
			m_SgcLodSlot = null;
			m_SgcLodBody = null;
		}

		float age = (state.uptime - m_SgcNearbyAt) * 1000.0;
		bool valid = limit > 0 && m_SgcNearbyCache && m_SgcNearbyBody == m_Npc && age >= 0 && age < limit;
		bool vitalChange = state.npc.health < m_SgcNearbyHealth || state.npc.water < 1800 || state.npc.energy < 1800;
		bool sameCommand = m_SgcNearbyCommand == m_CmdId && m_SgcNearbyCommandStatus == m_CmdStatus;
		bool sameSideCommand = m_SgcNearbySideCommand == m_SideCmdId && m_SgcNearbySideCommandStatus == m_SideCmdStatus;
		if (valid && !urgent && !vitalChange && sameCommand && sameSideCommand && vector.Distance(position, m_SgcNearbyPosition) <= 4.0)
		{
			state.nearby = m_SgcNearbyCache;
			state.nearby_age_ms = Math.Round(age);
			if (position != m_SgcNearbyPosition)
			{
				foreach (IsuEntityInfo observed : state.nearby)
					observed.distance = vector.Distance(position, Vector(observed.x, observed.y, observed.z));
			}
			return;
		}

		float started = SgcPerformance.Begin();
		CollectNearby(state, position);
		SgcPerformance.EndPhase(SgcPerformance.NEARBY, started);
		if (limit <= 0)
		{
			m_SgcNearbyCache = null;
			m_SgcNearbyBody = null;
			return;
		}

		m_SgcNearbyCache = state.nearby;
		m_SgcNearbyBody = m_Npc;
		m_SgcNearbyAt = state.uptime;
		m_SgcNearbyPosition = position;
		m_SgcNearbyHealth = state.npc.health;
		m_SgcNearbyCommand = m_CmdId;
		m_SgcNearbyCommandStatus = m_CmdStatus;
		m_SgcNearbySideCommand = m_SideCmdId;
		m_SgcNearbySideCommandStatus = m_SideCmdStatus;
	}

	private void CollectInventory(IsuState state)
	{
		array<EntityAI> items = new array<EntityAI>();
		m_Npc.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);

		EntityAI inHands = m_Npc.GetHumanInventory().GetEntityInHands();

		foreach (EntityAI ent : items)
		{
			if (ent == m_Npc)
				continue;

			ItemBase item = ItemBase.Cast(ent);
			if (!item)
				continue;

			IsuItemInfo info = new IsuItemInfo();
			info.classname = item.GetType();
			info.quantity = item.GetQuantity();
			// Magazine und Ammo-Stapel (Ammo_* sind Magazine-Unterklassen):
			// echte Patronenzahl statt der generischen ItemBase-Menge, die immer
			// 1.0 meldete ("x1" -> Viktor glaubte, nur eine Patrone zu haben).
			Magazine magInfo = Magazine.Cast(item);
			if (magInfo)
				info.quantity = magInfo.GetAmmoCount();
			info.health = item.GetHealth("", "");
			info.in_hands = (ent == inHands);
			info.kind = ClassifyItem(item);
			info.frozen = item.GetIsFrozen();
			info.temperature = item.GetTemperature();
			Edible_Base foodInfo = Edible_Base.Cast(item);
			if (foodInfo)
			{
				if (foodInfo.GetFoodStage())
					info.food_stage = foodInfo.GetFoodStageType();
				if (IsDrinkItem(foodInfo))
				{
					info.liquid_type = foodInfo.GetLiquidType();
					info.liquid_safe = IsSafeDrink(foodInfo);
				}
				else
				{
					info.food_safe = IsSafeFood(foodInfo);
				}
			}

			// Steckt das Item IN EINER WAFFE (Magazin/Optik)? Dann den Traeger
			// melden - sonst sieht ein gestecktes Magazin wie ein freies Item
			// aus und drop darauf scheitert lautlos. Items in Taschen/Rucksack
			// sind dagegen normal ablegbar, die NICHT markieren.
			EntityAI parent = item.GetHierarchyParent();
			if (parent && Weapon_Base.Cast(parent))
				info.parent = parent.GetType();

			// Am Koerper getragen (Slot-Attachment direkt am NPC, nicht Hand,
			// nicht Cargo) - Grundlage fuer die Kleidungswahl (dress_best).
			if (parent && parent == m_Npc && ent != inHands)
				info.worn = true;

			// Kleidung: Waerme/Slot aus der Config, Stauraum vom Entity
			if (info.kind == "clothing")
			{
				float cw;
				int cs;
				string csl;
				ClothingStats(info.classname, cw, cs, csl);
				info.warmth = cw;
				info.cargo_size = ItemCargoSize(item);
				if (info.cargo_size == 0)
					info.cargo_size = cs;
				info.slot = csl;
				if (SgcWorldSlot() && !info.worn && !info.in_hands && info.health > 0)
					info.rag_source = SgcIsRagSource(item);
			}

			// Waffen haben keine GetQuantity (stand immer "x0", obwohl
			// geladen) - stattdessen die echte Munition zaehlen:
			// Magazin + internes Magazin + Kammer.
			Weapon_Base weaponItem = Weapon_Base.Cast(item);
			if (weaponItem)
				info.quantity = Isu_WeaponAmmoCount(weaponItem);

			state.inventory.Insert(info);
		}
	}

	// Gesamte Munition einer Waffe: eingestecktes Magazin + internes
	// Magazin (Mosin, Flinten) + Patrone in der Kammer, ueber alle Laeufe.
	private int Isu_WeaponAmmoCount(Weapon_Base weapon)
	{
		int total = 0;
		for (int mi = 0; mi < weapon.GetMuzzleCount(); mi++)
		{
			Magazine mag = weapon.GetMagazine(mi);
			if (mag)
				total += mag.GetAmmoCount();
			total += weapon.GetInternalMagazineCartridgeCount(mi);
			if (weapon.IsChamberFull(mi) && !weapon.IsChamberFiredOut(mi))
				total += 1;
		}
		return total;
	}

	private string ClassifyItem(ItemBase item)
	{
		if (IsMedicalItem(item))
			return "medical";
		Edible_Base edible = Edible_Base.Cast(item);
		if (edible)
		{
			if (IsDrinkItem(edible))
				return "drink";
			return "food";
		}

		if (Weapon_Base.Cast(item))
			return "firearm";

		if (Magazine.Cast(item))
			return "ammo";

		if (Clothing.Cast(item))
			return "clothing";

		return "other";
	}

	// Kleidungs-Kennwerte aus der Item-Config, pro Classname gecacht:
	// warmth = heatIsolation (0..1), cargoSize = Stauraum in Slots
	// (Breite*Hoehe der Cargo-Klasse, 0 = keiner), slot = erster
	// Koerper-Slot (Body/Legs/Feet/Headgear/Gloves/Vest/Back/Shoulder).
	// Grundlage fuer die systematische Kleidungswahl des Gehirns
	// (frieren -> Waerme zaehlt, moderat -> Stauraum zaehlt).
	private void ClothingStats(string type, out float warmth, out int cargoSize, out string slot)
	{
		if (s_WarmthCache.Contains(type))
		{
			warmth = s_WarmthCache.Get(type);
			cargoSize = s_CargoCache.Get(type);
			slot = s_SlotCache.Get(type);
			return;
		}

		string cfg = "CfgVehicles " + type + " ";
		warmth = GetGame().ConfigGetFloat(cfg + "heatIsolation");

		// Cargo-Groesse per Config schlug fehl (Vererbungs-Pfad liefert 0) -
		// der Cache haelt hier nur den Config-Versuch als Fallback; die echte
		// Groesse kommt in ItemCargoSize direkt vom Entity.
		cargoSize = 0;
		array<int> dims = new array<int>();
		GetGame().ConfigGetIntArray(cfg + "Cargo itemsCargoSize", dims);
		if (dims.Count() >= 2)
			cargoSize = dims.Get(0) * dims.Get(1);

		slot = "";
		TStringArray slots = new TStringArray();
		GetGame().ConfigGetTextArray(cfg + "inventorySlot", slots);
		if (slots.Count() > 0)
			slot = slots.Get(0);

		s_WarmthCache.Insert(type, warmth);
		s_CargoCache.Insert(type, cargoSize);
		s_SlotCache.Insert(type, slot);
	}

	// Echte Cargo-Kapazitaet (Slots) direkt vom Entity - der Config-Pfad
	// "Cargo itemsCargoSize" liefert ueber die Vererbung 0.
	private int ItemCargoSize(ItemBase item)
	{
		if (!item || !item.GetInventory())
			return 0;
		CargoBase cargo = item.GetInventory().GetCargo();
		if (!cargo)
			return 0;
		return cargo.GetWidth() * cargo.GetHeight();
	}

	private void CollectNearby(IsuState state, vector center)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		float queryStarted = SgcPerformance.Begin();
		GetGame().GetObjectsAtPosition3D(center, 100, objects, cargos);
		SgcPerformance.EndPhase(SgcPerformance.NEARBY_QUERY, queryStarted);

		int itemCount = 0;
		IsuEntityInfo nearestLogTree;

		foreach (Object obj : objects)
		{
			if (!obj || obj == m_Npc)
				continue;

			if (obj.IsTree())
			{
				vector treePosition = obj.GetPosition();
				WoodBase tree = WoodBase.Cast(obj);
				if (tree && Dist2D(center, treePosition) <= 18.0 && tree.IsCuttable() && !tree.IsDamageDestroyed() && tree.GetPrimaryOutput() == "WoodenLog")
				{
					treePosition[1] = GetGame().SurfaceY(treePosition[0], treePosition[2]);
					float treeDistance = vector.Distance(center, treePosition);
					if (treeDistance <= 18.0 && (!nearestLogTree || treeDistance < nearestLogTree.distance))
					{
						nearestLogTree = new IsuEntityInfo();
						nearestLogTree.classname = tree.GetType();
						nearestLogTree.x = treePosition[0];
						nearestLogTree.y = treePosition[1];
						nearestLogTree.z = treePosition[2];
						nearestLogTree.distance = treeDistance;
						nearestLogTree.kind = "log_tree";
						nearestLogTree.resource_quantity = tree.GetHealth("", "");
					}
				}
				continue;
			}

			string classname = obj.GetType();
			string kind;
			eAIBase otherAi;
			PlayerBase player;
			DayZInfected infected;
			AnimalBase animal;
			CarScript car;
			FireplaceBase fireplace;
			GardenBase garden;
			ItemBase item;

			if (classname.Contains("Well_Pump"))
			{
				kind = "water";
			}
			else if (Class.CastTo(fireplace, obj))
			{
				if (fireplace.IsBurning())
					kind = "fire_burning";
				else
					kind = "fire";
			}
			else if (Class.CastTo(garden, obj))
			{
				kind = "garden";
			}
			else if (Class.CastTo(otherAi, obj) && otherAi.IsAlive())
			{
				kind = "ai";
			}
			else if (Class.CastTo(player, obj))
			{
				if (!player.IsAlive())
					kind = "corpse";
				else
					kind = "player";
			}
			else if (Class.CastTo(infected, obj))
			{
				// Tote Infizierte sind lootbare Leichen
				if (!infected.IsAlive())
					kind = "corpse";
				else
					kind = "infected";
			}
			else if (Class.CastTo(animal, obj))
			{
				// Tote Tiere sind verwertbare Beute (Befehl: harvest)
				if (!animal.IsAlive())
					kind = "animal_corpse";
				else
					kind = "animal";
			}
			else if (Class.CastTo(car, obj))
			{
				kind = "vehicle";
			}
			else if (Class.CastTo(item, obj))
			{
				// Keep loose items separate from equipment and container cargo.
				if (itemCount >= 30 || item.GetHierarchyParent())
					continue;
				kind = "item";
			}
			else
			{
				continue;
			}

			vector p = obj.GetPosition();
			float distance = vector.Distance(center, p);
			if (distance > 40 && (kind == "item" || kind == "garden"))
				continue;

			IsuEntityInfo info = new IsuEntityInfo();
			info.classname = classname;
			info.kind = kind;
			info.x = p[0];
			info.y = p[1];
			info.z = p[2];
			info.distance = distance;
			if (kind == "ai")
			{
				info.name = IsuAgentRegistry.AgentName(otherAi);
			}
			else if (kind == "player")
			{
				if (player.GetIdentity())
					info.name = player.GetIdentity().GetName();
			}
			else if (kind == "garden")
			{
				array<ref Slot> gardenSlots = garden.GetSlots();
				for (int gardenIndex = 0; gardenIndex < gardenSlots.Count(); gardenIndex++)
				{
					PlantBase gardenPlant = gardenSlots.Get(gardenIndex).GetPlant();
					if (gardenPlant && gardenPlant.IsHarvestable())
						info.harvestable = true;
				}
			}
			else if (kind == "item")
			{
#ifdef BS_BaseBuilding
				if (item.m_SgcBsSupplyOwner != "")
				{
					if (item.m_SgcBsSupplyOwner != m_Npc.SgcTerritoryOwnerID() || item.IsRuined() || item.IsPendingDeletion())
						continue;
					info.kind = "bs_supply";
					info.resource_quantity = BSBB_Materials.Units(item);
					info.supply_site_x = item.m_SgcBsSupplySite[0];
					info.supply_site_z = item.m_SgcBsSupplySite[2];
				}
#endif
				info.item_kind = GroundItemKind(item);
				info.cargo = CountContents(item);
				if (PileOfWoodenPlanks.Cast(item))
					info.resource_quantity = item.GetQuantity();
				// Boden-Kleidung: Waerme/Slot aus der Config, Stauraum vom Entity
				if (info.item_kind == "clothing")
				{
					float gw;
					int gs;
					string gsl;
					ClothingStats(info.classname, gw, gs, gsl);
					info.warmth = gw;
					info.cargo_size = ItemCargoSize(item);
					if (info.cargo_size == 0)
						info.cargo_size = gs;
					info.slot = gsl;
				}
				itemCount++;
			}
			else if (kind == "corpse")
			{
				info.cargo = CountContents(EntityAI.Cast(obj));
			}

			state.nearby.Insert(info);

			if (state.nearby.Count() >= 40)
				break;
		}
		if (nearestLogTree && state.nearby.Count() < 40)
			state.nearby.Insert(nearestLogTree);

		// Nachlauf: Bodenitems markieren, die direkt bei einem anderen Bot
		// liegen (wahrscheinlich dessen frische Ablage, kein freies Loot) -
		// haelt die Bots davon ab, sich gegenseitig zu umkreisen.
		// WICHTIG: Index-Schleifen statt verschachtelter foreach ueber
		// DASSELBE Array - foreach teilt in EnforceScript den Array-Cursor,
		// die innere Schleife wuerde die aeussere verstuempeln.
		int nearCnt = state.nearby.Count();
		for (int oi = 0; oi < nearCnt; oi++)
		{
			IsuEntityInfo it = state.nearby.Get(oi);
			if (it.kind != "item")
				continue;
			for (int ii = 0; ii < nearCnt; ii++)
			{
				IsuEntityInfo other = state.nearby.Get(ii);
				if (other.kind != "ai" || other.name == "")
					continue;
				float dx = it.x - other.x;
				float dz = it.z - other.z;
				if (dx * dx + dz * dz < 4.0)   // < 2 m
				{
					it.near = other.name;
					break;
				}
			}
		}
	}

	// Grob-Klassifikation eines Bodenitems fuers Priorisieren auf der
	// LLM-Seite. Attachments (Optik, Schaft...) extra ausweisen, damit sie
	// nicht als "Waffe" zwischen den Bots zirkulieren.
	private string GroundItemKind(ItemBase item)
	{
		string t = item.GetType();
		// "Light"/"Rail" bewusst NICHT als Marker: faengt sonst Chemlight,
		// Flashlight u.ae. ab (die sollen aufgehoben werden). Waffenlampe
		// gezielt ueber "TLRLight".
		if (t.Contains("Optic") || t.Contains("Bttstck") || t.Contains("Hndgrd") || t.Contains("Suppressor") || t.Contains("Compensator") || t.Contains("Bayonet") || t.Contains("TLRLight") || t.Contains("Buttstock") || t.Contains("Handguard"))
			return "attachment";
		if (Weapon_Base.Cast(item))
			return "firearm";
		if (Magazine.Cast(item))
			return "ammo";
		return ClassifyItem(item);
	}

	// Welt-Zustand: In-Game-Zeit, Sonnenphase, Wetter. Laeuft auch ohne NPC
	// (Zeit/Wetter sind global); nur temp_c braucht den NPC (Environment).
	private void CollectWorld(IsuState state)
	{
		int year;
		int month;
		int day;
		int hour;
		int minute;
		GetGame().GetWorld().GetDate(year, month, day, hour, minute);

		string hh = hour.ToString();
		if (hour < 10)
			hh = "0" + hh;
		string mm = minute.ToString();
		if (minute < 10)
			mm = "0" + mm;
		state.world.time = hh + ":" + mm;

		// Sonnenphase grob nach Jahreszeit (Mittelbreiten wie Chernarus/Livonia):
		// Sommer lange, Winter kurze Tage. Die Heuristik reicht fuers Verhalten
		// (Aufbruch, Nachtwache) - echte Sonnenstands-Berechnung waere Overkill.
		int sunrise;
		int sunset;
		if (month >= 5 && month <= 8)
		{
			sunrise = 5;
			sunset = 21;
		}
		else if (month == 3 || month == 4 || month == 9 || month == 10)
		{
			sunrise = 6;
			sunset = 19;
		}
		else
		{
			sunrise = 8;
			sunset = 17;
		}

		string sun = "night";
		if (hour >= sunrise - 1 && hour < sunrise + 1)
			sun = "dawn";
		else if (hour >= sunrise + 1 && hour < sunset - 1)
			sun = "day";
		else if (hour >= sunset - 1 && hour < sunset + 1)
			sun = "dusk";
		state.world.sun = sun;

		Weather weather = GetGame().GetWeather();
		if (weather)
		{
			state.world.rain = weather.GetRain().GetActual();
			state.world.fog = weather.GetFog().GetActual();
			state.world.wind = weather.GetWindSpeed();
		}

		// Umgebungstemperatur am NPC (Environment rechnet Hoehe, Innenraum,
		// Naesse-Umfeld und Waermequellen mit ein)
		if (m_Npc && m_Npc.m_Environment)
			state.world.temp_c = m_Npc.m_Environment.GetTemperature();
	}

	// Krankheits-Erreger des NPC (PlayerAgentPool). Melde-Schwelle = halbe
	// Vanilla-Aktivierungsschwelle (cholera.c 250, salmonella.c 60,
	// influenza.c 600, woundinfection.c 100, braindisease.c 2000) - so kann
	// das Gehirn reagieren (Tabletten, Wasser abkochen), BEVOR die Symptome
	// zuschlagen. Erreger unter der Schwelle tauchen NICHT auf.
	private void CollectDisease(IsuState state)
	{
		AddDiseaseAgent(state, "cholera", eAgents.CHOLERA, 125);
		AddDiseaseAgent(state, "salmonella", eAgents.SALMONELLA, 30);
		AddDiseaseAgent(state, "influenza", eAgents.INFLUENZA, 300);
		AddDiseaseAgent(state, "wound", eAgents.WOUND_AGENT, 50);
		AddDiseaseAgent(state, "brain", eAgents.BRAIN, 1000);
		state.npc.disease.sick = state.npc.disease.agents.Count() > 0;
	}

	private void AddDiseaseAgent(IsuState state, string name, int agentId, int threshold)
	{
		int agentCount = m_Npc.GetSingleAgentCount(agentId);
		if (agentCount >= threshold)
			state.npc.disease.agents.Set(name, agentCount);
	}

	// --------------------------------------------------------------- Helpers

	private bool StartWalk(vector target)
	{
		m_MoveTarget = target;

		// Falls der NPC aus einem alten Dormant-Zustand eingefroren ist
		m_Npc.DisableSimulation(false);

		// Wegpunkte steuern immer die EIGENE Gruppe (beendet ein follow)
		EnsureOwnGroup();

		eAIGroup group = m_Npc.GetGroup();
		if (!group)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "npc hat keine eAIGroup";
			return false;
		}

		group.ClearWaypoints();
		group.AddWaypoint(m_MoveTarget);
		group.SetWaypointBehaviour(eAIWaypointBehavior.ONCE);

		// Tempo nach sling-Zustand: geschultert -> Sprint, sonst normal.
		// (flee/sling ueberschreiben danach selbst, wo Sprint gewollt ist.)
		if (m_Slinged)
			m_Npc.SetMovementSpeedLimits(3.0, 3.0);
		else
			m_Npc.SetMovementSpeedLimits(2.0, 3.0);

		m_CmdStartTime = GetGame().GetTickTime();
		m_LastProgressTime = m_CmdStartTime;
		m_BestDist = Dist2D(m_Npc.GetPosition(), m_MoveTarget);
		return true;
	}

	private ItemBase FindNearestGroundItem(string classnameFilter, float radius)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), radius, objects, cargos);

		// EXAKTER Classname-Treffer hat Vorrang, sonst ein Teilstring-Treffer
		// (z.B. "WolfSteak" -> "WolfSteakMeat"). Frueher war es ein exakter
		// Vollname-Vergleich: ein ungefaehrer Name fand NICHTS, und ein leerer
		// Filter (Gehirn vertippt den Parameter) griff das naechste BELIEBIGE
		// Item - daher der Bug "pickup(WolfSteakMeat)" -> FieldShovel/LargeTent.
		ItemBase nearestExact = null;
		float nearestExactDist = radius + 1;
		ItemBase nearestSub = null;
		float nearestSubDist = radius + 1;

		foreach (Object obj : objects)
		{
			ItemBase item = ItemBase.Cast(obj);
			if (!item || item.GetHierarchyParent())
				continue;
#ifdef BS_BaseBuilding
			if (item.m_SgcBsSupplyOwner != "")
				continue;
#endif
			// Beansprucht ein anderer Bot dieses Item schon, nicht hinlaufen
			// (verhindert das Tanzen mehrerer Bots um dieselbe Beute)
			if (IsClaimedByOther(item))
				continue;

			float dist = vector.Distance(m_Npc.GetPosition(), item.GetPosition());
			string t = item.GetType();
			if (classnameFilter == "")
			{
				// Kein Filter: naechstes beliebiges Item (nur bewusstes pickup())
				if (dist < nearestSubDist)
				{
					nearestSubDist = dist;
					nearestSub = item;
				}
				continue;
			}
			if (t == classnameFilter)
			{
				if (dist < nearestExactDist)
				{
					nearestExactDist = dist;
					nearestExact = item;
				}
			}
			else if (t.IndexOf(classnameFilter) > -1)
			{
				if (dist < nearestSubDist)
				{
					nearestSubDist = dist;
					nearestSub = item;
				}
			}
		}

		if (nearestExact)
			return nearestExact;
		return nearestSub;
	}

	// Raubtier-Heuristik (Classname, case-sensitiv wie die Loot-Filter): nur
	// Wolf/Baer zaehlen als Gegner, passive Tiere (Kuh, Reh, Ziege) NICHT. Live-
	// Wolf = Animal_CanisLupus_*, Baer = Animal_UrsusArctos bzw. modded Bear_*.
	private bool IsPredator(string classname)
	{
		return classname.IndexOf("Bear") > -1 || classname.IndexOf("Wolf") > -1 || classname.IndexOf("CanisLupus") > -1 || classname.IndexOf("Ursus") > -1;
	}

	// Naechstes feindliches Ziel: Infizierte ODER lebende Raubtiere (Wolf/Baer).
	// Im Battle-Royale ZUSAETZLICH rivalisierende Agenten und der menschliche
	// Spieler (Free-for-all) - damit das explizite engage des Gehirns nicht ins
	// Leere laeuft, waehrend das eAI-Auto-Gefecht ohnehin auf Sicht feuert.
	// Passive Tiere bleiben aussen vor, Spieler/Agenten nur im BR.
	private EntityAI FindNearestHostile(float radius)
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargos = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(m_Npc.GetPosition(), radius, objects, cargos);

		EntityAI nearest = null;
		float nearestDist = radius + 1;

		foreach (Object obj : objects)
		{
			EntityAI cand = null;
			DayZInfected infected = DayZInfected.Cast(obj);
			if (infected && infected.IsAlive())
			{
				cand = infected;
			}
			else
			{
				AnimalBase animal = AnimalBase.Cast(obj);
				if (animal && animal.IsAlive() && IsPredator(animal.GetType()))
					cand = animal;
			}

			if (!cand)
				continue;

			float dist = vector.Distance(m_Npc.GetPosition(), cand.GetPosition());
			if (dist < nearestDist)
			{
				nearestDist = dist;
				nearest = cand;
			}
		}

		// Battle-Royale: rivalisierende Agenten + menschlicher Spieler als Ziel.
		// Spieler/AI tauchen NICHT zuverlaessig in GetObjectsAtPosition3D auf,
		// daher ueber die Spielerliste suchen (so macht es auch die Engine).
		if (IsuAgentRegistry.IsBrMode(m_Npc))
		{
			array<Man> players = new array<Man>();
			GetGame().GetPlayers(players);
			foreach (Man man : players)
			{
				PlayerBase pb = PlayerBase.Cast(man);
				if (!pb || !pb.IsAlive() || pb == m_Npc)
					continue;
				eAIBase otherAI = eAIBase.Cast(man);
				bool isHuman = (otherAI == null && pb.GetIdentity() != null);
				bool isRivalAgent = (otherAI != null && IsuAgentRegistry.IsAgent(otherAI));
				if (!isHuman && !isRivalAgent)
					continue;
				float pdist = vector.Distance(m_Npc.GetPosition(), pb.GetPosition());
				if (pdist <= radius && pdist < nearestDist)
				{
					nearestDist = pdist;
					nearest = pb;
				}
			}
		}

		return nearest;
	}

	// Wie NpcReady, aber zusaetzlich: nicht im Fahrzeug (fuer Bewegungsbefehle)
	private bool NpcReadyOnFoot()
	{
		if (!NpcReady())
			return false;

		if (m_Npc.IsInTransport())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "du sitzt in einem Fahrzeug - erst vehicle_exit";
			return false;
		}

		return true;
	}

	private bool NpcReady()
	{
		if (!m_Npc)
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "kein npc gespawnt";
			return false;
		}

		if (!m_Npc.IsAlive())
		{
			m_CmdStatus = "failed";
			m_CmdDetail = "npc ist tot";
			return false;
		}

		return true;
	}

	private vector ResolvePos(IsuCommand cmd)
	{
		float y = cmd.y;
		if (y <= 0)
			y = GetGame().SurfaceY(cmd.x, cmd.z);
		return Vector(cmd.x, y, cmd.z);
	}

	private float Dist2D(vector a, vector b)
	{
		a[1] = 0;
		b[1] = 0;
		return vector.Distance(a, b);
	}

	private void LogError(string msg)
	{
		Print("[IsuSurvivor] FEHLER: " + msg);
		m_Errors.Insert(msg);
		while (m_Errors.Count() > 10)
			m_Errors.RemoveOrdered(0);
	}
}

// HINWEIS: Der Server-RPC-Empfang fuer den Spieler-Direktbefehl liegt jetzt in
// 4_World (IsuArenaControl, modded PlayerBase OnRPC -> RelayNpcCommand schreibt
// npc_command.txt). Hier liest IsuBridge.TickNpcCommand die Datei und ruft
// OnPlayerNpcCommand. Ein modded PlayerBase in 5_Mission warf zuvor
// "Unknown type 'PlayerBase'" - darum der Umweg ueber 4_World wie beim
// Arena-Befehl.
