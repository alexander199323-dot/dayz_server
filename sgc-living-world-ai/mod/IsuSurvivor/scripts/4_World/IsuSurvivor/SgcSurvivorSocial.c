class SgcAggressorMemory
{
	ref array<string> Attackers = new array<string>();
}

class SgcSurvivorSocial
{
	static ref map<eAIBase, string> Slots = new map<eAIBase, string>();
	static ref map<eAIBase, string> Teams = new map<eAIBase, string>();
	static ref set<eAIBase> Hostile = new set<eAIBase>();
	static ref map<string, ref SgcAggressorMemory> Memories = new map<string, ref SgcAggressorMemory>();

	static void Register(eAIBase ai, string slot, string team, bool hostile)
	{
		if (!ai || slot == "")
			return;
		Forget(ai);
		Slots.Set(ai, slot);
		if (team != "")
			Teams.Set(ai, team);
		if (hostile)
			Hostile.Insert(ai);
		Memory(slot);
	}

	static void Forget(eAIBase ai)
	{
		if (!ai)
			return;
		Slots.Remove(ai);
		Teams.Remove(ai);
		int index = Hostile.Find(ai);
		if (index >= 0)
			Hostile.Remove(index);
	}

	static SgcAggressorMemory Memory(string slot)
	{
		SgcAggressorMemory memory;
		if (!Memories.Find(slot, memory))
		{
			memory = new SgcAggressorMemory();
			string path = "$profile:IsuSurvivor/sgc_grudges_" + slot + ".json";
			if (FileExist(path))
				JsonFileLoader<SgcAggressorMemory>.JsonLoadFile(path, memory);
			if (!memory)
				memory = new SgcAggressorMemory();
			if (!memory.Attackers)
				memory.Attackers = new array<string>();
			Memories.Set(slot, memory);
		}
		return memory;
	}

	static string ActorKey(PlayerBase actor)
	{
		if (!actor)
			return "";
		eAIBase ai = eAIBase.Cast(actor);
		string slot;
		if (ai)
		{
			if (Slots.Find(ai, slot))
				return "ai:" + slot;
			return "";
		}
		PlayerIdentity identity = actor.GetIdentity();
		if (identity && identity.GetPlainId() != "")
			return "player:" + identity.GetPlainId();
		return "";
	}

	static void RememberHit(eAIBase victim, EntityAI source)
	{
		string slot;
		if (!source || !Slots.Find(victim, slot))
			return;
		PlayerBase attacker = PlayerBase.Cast(source);
		if (!attacker)
			attacker = PlayerBase.Cast(source.GetHierarchyRootPlayer());
		if (!attacker || attacker == victim)
			return;
		string key = ActorKey(attacker);
		if (key == "")
			return;
		SgcAggressorMemory memory = Memory(slot);
		if (memory.Attackers.Find(key) >= 0)
			return;
		if (memory.Attackers.Count() >= 24)
			memory.Attackers.RemoveOrdered(0);
		memory.Attackers.Insert(key);
		JsonFileLoader<SgcAggressorMemory>.JsonSaveFile("$profile:IsuSurvivor/sgc_grudges_" + slot + ".json", memory);
	}

	static bool Disposition(eAIBase ai, EntityAI other, out bool enemy)
	{
		string slot;
		PlayerBase actor = PlayerBase.Cast(other);
		if (!actor || !Slots.Find(ai, slot))
			return false;
		eAIBase otherAI = eAIBase.Cast(actor);
		string team;
		string otherTeam;
		if (otherAI && Teams.Find(ai, team) && Teams.Find(otherAI, otherTeam) && team == otherTeam)
		{
			enemy = false;
			return true;
		}
		string key = ActorKey(actor);
		if (key == "")
			return false;
		if (ai.Expansion_IsInSafeZone() || actor.Expansion_IsInSafeZone())
		{
			enemy = false;
			return true;
		}
		SgcAggressorMemory memory = Memory(slot);
		if (Hostile.Find(ai) >= 0 || memory.Attackers.Find(key) >= 0)
		{
			enemy = true;
			return true;
		}
		return false;
	}
}

modded class eAIBase
{
	override void EEHitBy(TotalDamageResult damageResult, int damageType, EntityAI source, int component, string dmgZone, string ammo, vector modelPos, float speedCoef)
	{
		if (GetGame().IsDedicatedServer())
			SgcSurvivorSocial.RememberHit(this, source);
		super.EEHitBy(damageResult, damageType, source, component, dmgZone, ammo, modelPos, speedCoef);
	}
}
