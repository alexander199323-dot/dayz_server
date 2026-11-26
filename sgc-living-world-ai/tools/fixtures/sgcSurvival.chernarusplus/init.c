bool s_SgcFixtureThirsty;
bool s_SgcFixtureHungry;

void SgcSeedFixtureVitals()
{
	if (!s_SgcFixtureThirsty)
	{
		eAIBase thirsty = IsuAgentRegistry.FindByName("Resource fixture 0");
		if (thirsty)
		{
			thirsty.GetStatWater().Set(1750);
			s_SgcFixtureThirsty = true;
		}
	}
	if (!s_SgcFixtureHungry)
	{
		eAIBase hungry = IsuAgentRegistry.FindByName("Resource fixture 1");
		if (hungry)
		{
			hungry.GetStatEnergy().Set(1750);
			s_SgcFixtureHungry = true;
		}
	}
	if (s_SgcFixtureThirsty && s_SgcFixtureHungry)
		GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).Remove(SgcSeedFixtureVitals);
}

void main()
{
	if (GetGame().IsDedicatedServer() && FileExist("$profile:IsuSurvivor/sgc-survival-fixture.txt"))
		GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).CallLater(SgcSeedFixtureVitals, 1000, true);
}

Mission CreateCustomMission(string path)
{
	return new MissionServer();
}
