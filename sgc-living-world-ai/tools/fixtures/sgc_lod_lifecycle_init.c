class SgcLodLifecycleFixture
{
	static const string NAME = "SGC lifecycle fixture";
	static const string GROUP = "SGC_sgcworld01";
	static const string MARKER = "Nail";
	static const string PHASE_FILE = "$profile:IsuSurvivor/sgc-lod-lifecycle-phase.txt";

	private static string s_LastPhase;
	private static vector s_Position;
	private static float s_Health;
	private static float s_Energy;
	private static float s_Water;
	private static int s_OldIdLow;
	private static int s_OldIdHigh;
	private static ref map<string, int> s_Inventory;

	static void Result(string phase, string state, string detail)
	{
		Print("[SgcLodLifecycle] phase=" + phase + " result=" + state + " detail=" + detail);
	}

	private static int CountGroups()
	{
		int count;
		foreach (eAIGroup group : eAIGroup.s_PersistentGroups)
		{
			if (group && group.m_BaseName == GROUP)
				count++;
		}
		return count;
	}

	private static string InventoryPath(EntityAI item, eAIBase actor)
	{
		string path;
		while (item && item != actor)
		{
			InventoryLocation location = new InventoryLocation();
			if (!item.GetInventory().GetCurrentInventoryLocation(location))
				return "";
			int kind = location.GetType();
			string entry = item.GetType() + ":" + kind.ToString();
			if (kind == InventoryLocationType.ATTACHMENT)
			{
				int slot = location.GetSlot();
				entry += ":" + slot.ToString();
			}
			path = "/" + entry + path;
			item = item.GetHierarchyParent();
		}
		if (item != actor)
			return "";
		return path;
	}

	private static bool ReadInventory(eAIBase actor, map<string, int> counts)
	{
		array<EntityAI> items = new array<EntityAI>();
		actor.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
		int markers;
		ItemBase pack = ItemBase.Cast(actor.FindAttachmentBySlotName("Back"));
		foreach (EntityAI entity : items)
		{
			ItemBase item = ItemBase.Cast(entity);
			if (!item)
				continue;
			if (item.GetHierarchyRootPlayer() != actor)
				return false;
			string path = InventoryPath(item, actor);
			if (path == "")
				return false;
			float quantity = item.GetQuantity();
			Magazine magazine = Magazine.Cast(item);
			if (magazine)
				quantity = magazine.GetAmmoCount();
			float condition = item.GetHealth01("", "Health");
			string signature = path + ":" + quantity.ToString() + ":" + condition.ToString();
			int previous = 0;
			counts.Find(signature, previous);
			counts.Set(signature, previous + 1);
			if (item.IsKindOf(MARKER))
			{
				if (!pack || item.GetHierarchyParent() != pack || item.GetQuantity() != 27)
					return false;
				markers++;
			}
		}
		return markers == 1;
	}

	private static bool Seed(eAIBase actor)
	{
		ItemBase pack = ItemBase.Cast(actor.FindAttachmentBySlotName("Back"));
		if (!pack)
			return false;
		ItemBase marker = ItemBase.Cast(pack.GetInventory().CreateInInventory(MARKER));
		if (!marker)
			return false;
		marker.SetQuantity(27);
		marker.SetHealth01("", "Health", 0.61);
		actor.SetHealth01("", "Health", 0.84);
		actor.GetStatEnergy().Set(3250);
		actor.GetStatWater().Set(2750);
		s_Position = actor.GetPosition();
		s_Health = actor.GetHealth01("", "Health");
		s_Energy = actor.GetStatEnergy().Get();
		s_Water = actor.GetStatWater().Get();
		actor.GetNetworkID(s_OldIdLow, s_OldIdHigh);
		s_Inventory = new map<string, int>();
		return ReadInventory(actor, s_Inventory);
	}

	private static bool CheckActor(eAIBase actor)
	{
		if (!actor || !actor.IsAlive() || CountGroups() != 1)
			return false;
		eAIGroup group = actor.GetGroup();
		if (!group || group.m_BaseName != GROUP || group.Count() != 1 || group.GetLeader() != actor)
			return false;
		vector position = actor.GetPosition();
		if (vector.Distance(position, s_Position) > 1.5 || !SgcSpawnClearance.BodyClear(position, actor))
			return false;
		if (Math.AbsFloat(actor.GetHealth01("", "Health") - s_Health) > 0.03)
			return false;
		if (Math.AbsFloat(actor.GetStatEnergy().Get() - s_Energy) > 100 || Math.AbsFloat(actor.GetStatWater().Get() - s_Water) > 100)
			return false;
		map<string, int> current = new map<string, int>();
		if (!ReadInventory(actor, current) || !s_Inventory || current.Count() != s_Inventory.Count())
			return false;
		foreach (string key, int expected : s_Inventory)
		{
			int actual;
			if (!current.Find(key, actual) || actual != expected)
				return false;
		}
		return true;
	}

	private static bool OldBodyPresent()
	{
		if (s_OldIdLow == 0 && s_OldIdHigh == 0)
			return false;
		return GetGame().GetObjectByNetworkId(s_OldIdLow, s_OldIdHigh) != null;
	}

	private static bool MarkerOnGround()
	{
		array<Object> objects = new array<Object>();
		array<CargoBase> cargo = new array<CargoBase>();
		GetGame().GetObjectsAtPosition3D(s_Position, 8.0, objects, cargo);
		foreach (Object nearbyObject : objects)
		{
			EntityAI entity = EntityAI.Cast(nearbyObject);
			if (!entity || entity.GetHierarchyRootPlayer())
				continue;
			if (entity.IsKindOf(MARKER))
				return true;
			if (!entity.GetInventory())
				continue;
			array<EntityAI> held = new array<EntityAI>();
			entity.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, held);
			foreach (EntityAI child : held)
			{
				if (child && child.IsKindOf(MARKER) && !child.GetHierarchyRootPlayer())
					return true;
			}
		}
		return false;
	}

	static void Tick()
	{
		FileHandle handle = OpenFile(PHASE_FILE, FileMode.READ);
		if (handle == 0)
			return;
		string phase;
		FGets(handle, phase);
		CloseFile(handle);
		if (phase == "" || phase == s_LastPhase)
			return;

		eAIBase actor = IsuAgentRegistry.FindByName(NAME);
		int bodies = eAIBase.eAI_GetAll().Count();
		if (phase == "absent" && (actor || bodies != 0 || CountGroups() != 0 || OldBodyPresent()))
			return;

		s_LastPhase = phase;
		if (phase == "seed" && actor && bodies == 1 && Seed(actor) && CheckActor(actor) && !MarkerOnGround())
			Result(phase, "pass", "one_owned_inventory");
		else if (phase == "live" && bodies == 1 && CheckActor(actor) && !MarkerOnGround())
			Result(phase, "pass", "living_restore_rejected");
		else if (phase == "absent" && !MarkerOnGround() && SgcSpawnClearance.BodyClear(s_Position, null))
			Result(phase, "pass", "zero_bodies_groups_or_loose_markers");
		else if ((phase == "restored" || phase == "duplicate") && bodies == 1 && CheckActor(actor) && !MarkerOnGround())
			Result(phase, "pass", "one_restored_inventory");
		else
			Result(phase, "fail", "body_inventory_or_clearance_mismatch");
	}
}

void main()
{
	if (!GetGame().IsDedicatedServer() || !FileExist("$profile:IsuSurvivor/sgc-lod-lifecycle-test.txt"))
		return;
	SgcLodLifecycleFixture.Result("ready", "pass", "isolated_mission_initialized");
	GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).CallLater(SgcLodLifecycleFixture.Tick, 500, true);
}

Mission CreateCustomMission(string path)
{
	return new MissionServer();
}
