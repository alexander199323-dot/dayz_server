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

void SgcInspectFixtureFood()
{
	eAIBase hungry = IsuAgentRegistry.FindByName("Resource fixture 1");
	if (!hungry)
		return;

	array<EntityAI> inventory = new array<EntityAI>();
	hungry.GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, inventory);
	foreach (EntityAI entity : inventory)
	{
		Edible_Base food = Edible_Base.Cast(entity);
		if (!food || food.GetType() != "Crackers")
			continue;

		Print(string.Format("[SgcSurvivalFixture] food=%1 agents=%2 filtered_agents=%3 frozen=%4 ruined=%5 temp=%6 human_meat=%7 guts=%8 meat=%9", food.GetType(), food.GetAgents(), food.FilterAgents(food.GetAgents()), food.GetIsFrozen(), food.IsRuined(), food.GetTemperature(), food.IsKindOf("HumanSteakMeat"), food.IsKindOf("Guts"), food.IsMeat()));
		Print(string.Format("[SgcSurvivalFixture] quantity=%1 consumable=%2 open=%3 stage=%4", food.GetQuantity(), food.CanBeConsumed(), food.IsOpen(), food.GetFoodStageType()));
		GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).Remove(SgcInspectFixtureFood);
		return;
	}
}

void main()
{
	if (!GetGame().IsDedicatedServer() || !FileExist("$profile:IsuSurvivor/sgc-survival-fixture.txt"))
		return;

	GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).CallLater(SgcSeedFixtureVitals, 1000, true);
	GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).CallLater(SgcInspectFixtureFood, 200, true);
}

Mission CreateCustomMission(string path)
{
	return new MissionServer();
}
