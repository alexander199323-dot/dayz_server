class CfgPatches
{
	class IsuSurvivor
	{
		units[] = {};
		weapons[] = {};
		requiredVersion = 0.1;
		// CF must load before the versioned item storage overrides in 4_World.
		requiredAddons[] =
		{
			"DZ_Data",
			"DZ_Scripts",
			"JM_CF_Scripts"
		};
	};
};

class CfgMods
{
	class IsuSurvivor
	{
		dir = "IsuSurvivor";
		name = "ISU Survivor Agent Bridge";
		credits = "isualc AI";
		author = "isualc AI";
		version = "0.1.0";
		storageVersion = 1;
		extra = 0;
		type = "mod";

		dependencies[] = {"Game", "World", "Mission"};

		class defs
		{
			class gameScriptModule
			{
				value = "";
				files[] = {"IsuSurvivor/scripts/3_Game"};
			};
			class worldScriptModule
			{
				value = "";
				files[] = {"IsuSurvivor/scripts/4_World"};
			};
			class missionScriptModule
			{
				value = "";
				files[] = {"IsuSurvivor/scripts/5_Mission"};
			};
		};
	};
};
